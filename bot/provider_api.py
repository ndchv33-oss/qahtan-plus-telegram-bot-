"""Provider clients for SMM-panel APIs and the Pandora Digital reseller API."""

import ipaddress
import json
import socket
import time
import urllib.parse
import urllib.request
import urllib.error
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken


KEY_FILE = Path(__file__).resolve().parent / ".provider_key"
PANDORA_HOST = "api.pandoradigital.shop"


class AmbiguousOrderError(RuntimeError):
    """The API may have accepted an idempotent order but no response was received."""


def initialize_key():
    if not KEY_FILE.exists():
        key = Fernet.generate_key()
        KEY_FILE.write_bytes(key)
        KEY_FILE.chmod(0o600)
    return Fernet(KEY_FILE.read_bytes())


def encrypt_secret(value: str) -> str:
    return initialize_key().encrypt(value.encode()).decode()


def decrypt_secret(value: str) -> str:
    try:
        return initialize_key().decrypt(value.encode()).decode()
    except InvalidToken as exc:
        raise ValueError("Provider token cannot be decrypted; the local key may have changed.") from exc


def validate_api_url(url: str) -> str:
    """Accept public HTTPS provider URLs, including paths and query strings."""
    parsed = urllib.parse.urlsplit(url.strip())
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Use a public HTTPS API URL without embedded credentials.")
    try:
        addresses = {item[4][0] for item in socket.getaddrinfo(parsed.hostname, parsed.port or 443, type=socket.SOCK_STREAM)}
    except OSError as exc:
        raise ValueError("The provider host could not be resolved.") from exc
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise ValueError("Private and local network addresses are not accepted.")
    return url.strip()


def is_pandora_api(api_url: str) -> bool:
    parsed = urllib.parse.urlsplit(api_url)
    return parsed.hostname == PANDORA_HOST or (parsed.hostname or "").endswith(".pandoradigital.shop")


def _pandora_base(api_url: str) -> str:
    parsed = urllib.parse.urlsplit(api_url.strip())
    path = parsed.path.rstrip("/")
    if path.endswith("/docs") or path.endswith("/api/v1/docs") or path.endswith("/api/v1/products") or path.endswith("/api/v1/balance") or path in ("", "/"):
        path = "/api/v1"
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, path, "", "")).rstrip("/")


def _pandora_request(api_url: str, token: str, path: str, method="GET", data=None, params=None, idempotency_key=None, timeout=25):
    url = _pandora_base(api_url) + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    key = token.strip()
    if key.lower().startswith("bearer "):
        key = key[7:].strip()
    headers = {"Authorization": f"Bearer {key}", "Accept": "application/json"}
    body = None
    if data is not None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(2_000_000)
    except urllib.error.HTTPError as exc:
        raw = exc.read(100_000)
        try: error_body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError): error_body = {}
        error = error_body.get("error", {}) if isinstance(error_body, dict) else {}
        if exc.code >= 500:
            raise ConnectionError(f"Pandora API returned HTTP {exc.code}; order result may be pending.") from exc
        if isinstance(error, dict):
            code, message = error.get("code", "HTTP_ERROR"), error.get("message", str(exc))
            raise ValueError(f"{code}: {message}"[:400]) from exc
        raise ValueError(f"HTTP {exc.code}: {str(exc.reason)}") from exc
    try:
        result = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("Pandora API returned invalid JSON.") from exc
    if isinstance(result, dict) and isinstance(result.get("error"), dict):
        error = result["error"]
        raise ValueError(f"{error.get('code', 'API_ERROR')}: {error.get('message', 'Provider request failed.')}")
    return result


def _post(api_url: str, fields: dict, timeout: int = 20):
    body = urllib.parse.urlencode(fields).encode()
    request = urllib.request.Request(api_url, data=body, headers={"Content-Type": "application/x-www-form-urlencoded"}, method="POST")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read(2_000_000)
    try:
        result = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("Provider response was not valid JSON.") from exc
    if isinstance(result, dict) and result.get("error"):
        raise ValueError(str(result["error"])[:300])
    return result


def fetch_services(api_url: str, token: str):
    if is_pandora_api(api_url):
        items, cursor = [], None
        for _ in range(100):
            params = {"limit": 500}
            if cursor: params["cursor"] = cursor
            page = _pandora_request(api_url, token, "/products", params=params)
            page_items = page.get("items") if isinstance(page, dict) else None
            if not isinstance(page_items, list):
                raise ValueError("Pandora API response is missing the products list (`items`).")
            for item in page_items:
                if not isinstance(item, dict): continue
                name = str(item.get("name") or "").strip()
                variant_name = str(item.get("variant_name") or "").strip()
                display_name = f"{name} · {variant_name}" if variant_name else name
                remote_id = str(item.get("id") or "").strip()
                variant_id = str(item.get("variant_id") or "").strip()
                if not display_name or not remote_id: continue
                normalized = dict(item)
                normalized.update({
                    "id": f"{remote_id}::{variant_id}" if variant_id else remote_id,
                    "service": f"{remote_id}::{variant_id}" if variant_id else remote_id,
                    "name": display_name,
                    "category": str(item.get("category") or name or "Products"),
                    "rate": item.get("unit_price", "0"),
                    "rate_per": 1,
                    "stock": item.get("available_stock"),
                    "min": item.get("minimum_quantity", 1),
                    "max": item.get("maximum_quantity"),
                    "delivery_type": item.get("delivery_type", "instant"),
                    "api_provider": "pandora",
                })
                items.append(normalized)
            cursor = page.get("next_cursor")
            if not cursor: break
        else:
            raise ValueError("Pandora product catalog exceeded the 50,000 item sync limit.")
        return items
    result = _post(api_url, {"key": token, "action": "services"})
    if isinstance(result, dict):
        result = result.get("data", result.get("services"))
    if not isinstance(result, list):
        raise ValueError("Provider did not return a services list in the standard panel format.")
    return [service for service in result if isinstance(service, dict)]


def fetch_balance(api_url: str, token: str):
    if is_pandora_api(api_url):
        result = _pandora_request(api_url, token, "/balance")
        if not isinstance(result, dict) or result.get("available_balance") is None:
            raise ValueError("Pandora balance response is missing available_balance.")
        return {"balance": result["available_balance"], "reserved_balance": result.get("reserved_balance", "0.00"), "currency": result.get("currency", "USD")}
    result = _post(api_url, {"key": token, "action": "balance"})
    if not isinstance(result, dict) or result.get("balance") is None:
        raise ValueError("Provider did not return a balance in the standard panel format.")
    return {"balance": result["balance"], "currency": result.get("currency", "")}


def quote_product(api_url: str, token: str, product_id: str, quantity: int, variant_id=None):
    if not is_pandora_api(api_url):
        raise ValueError("Quotes are only supported by the Pandora Digital API adapter.")
    payload = {"product_id": product_id, "quantity": int(quantity)}
    if variant_id: payload["variant_id"] = variant_id
    return _pandora_request(api_url, token, "/quotes", method="POST", data=payload)


def get_order(api_url: str, token: str, order_id: str):
    if not is_pandora_api(api_url):
        raise ValueError("Order status lookup is only supported by the Pandora Digital API adapter.")
    return _pandora_request(api_url, token, "/orders/" + urllib.parse.quote(str(order_id), safe=""))


def submit_order(api_url: str, token: str, service_id: str, order_fields=None, quote=None, local_order_id=None):
    if is_pandora_api(api_url):
        product_id, separator, variant_id = service_id.partition("::")
        quote = quote or {}
        fields = order_fields or {}
        payload = {
            "product_id": product_id,
            "quantity": int(fields.get("quantity", 1)),
            "expected_unit_price": quote.get("unit_price"),
            "price_version": quote.get("price_version"),
            "client_order_reference": f"qahtan-{local_order_id}" if local_order_id else None,
        }
        if separator and variant_id: payload["variant_id"] = variant_id
        if fields.get("activation_targets"):
            payload["activation_targets"] = fields["activation_targets"]
        payload = {key: value for key, value in payload.items() if value is not None}
        if not local_order_id:
            raise ValueError("Pandora orders require a stable local order ID for idempotency.")
        idempotency_key = f"qahtan-order-{local_order_id}"
        last_error = None
        for attempt in range(2):
            try:
                return _pandora_request(api_url, token, "/orders", method="POST", data=payload, idempotency_key=idempotency_key)
            except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
                last_error = exc
                if attempt == 0: time.sleep(0.7)
        raise AmbiguousOrderError(f"No response after retrying with the same idempotency key: {last_error}")
    fields = {"key": token, "action": "add", "service": service_id}
    for name, value in (order_fields or {}).items():
        if name not in {"key", "action", "service"} and value is not None:
            fields[name] = str(value)
    result = _post(api_url, fields)
    if not isinstance(result, dict):
        raise ValueError("Provider returned an unexpected order response.")
    remote_id = result.get("order") or result.get("id")
    if remote_id is None:
        raise ValueError("Provider accepted no order ID.")
    return str(remote_id)
