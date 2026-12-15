"""Client for the common SMM-panel API contract (services and add)."""

import ipaddress
import json
import socket
import urllib.parse
import urllib.request
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken


KEY_FILE = Path(__file__).resolve().parent / ".provider_key"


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
    result = _post(api_url, {"key": token, "action": "services"})
    if isinstance(result, dict):
        result = result.get("data", result.get("services"))
    if not isinstance(result, list):
        raise ValueError("Provider did not return a services list in the standard panel format.")
    return [service for service in result if isinstance(service, dict)]


def fetch_balance(api_url: str, token: str):
    result = _post(api_url, {"key": token, "action": "balance"})
    if not isinstance(result, dict) or result.get("balance") is None:
        raise ValueError("Provider did not return a balance in the standard panel format.")
    return {"balance": result["balance"], "currency": result.get("currency", "")}


def submit_order(api_url: str, token: str, service_id: str, order_fields=None):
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
