export function classifyProviderError(error) {
    const message = String(error?.message ?? "");
    if (error?.definitiveProviderRejection === true) return { status: "request_rejected", safeToFailover: true };
    const match = message.match(/\bHTTP\s+(\d{3})\b|\((\d{3})\)/i);
    const httpStatus = Number(match?.[1] ?? match?.[2] ?? 0);
    if (httpStatus === 451) return { status: "restricted_location", httpStatus, safeToFailover: true };
    if (httpStatus === 401 || httpStatus === 403) return { status: "access_denied", httpStatus, safeToFailover: true };
    if (httpStatus === 429) return { status: "rate_limited", httpStatus, safeToFailover: false };
    if ([408, 409, 425].includes(httpStatus)) return { status: "ambiguous_response", httpStatus, safeToFailover: false };
    if (httpStatus >= 500) return { status: "provider_unavailable", httpStatus, safeToFailover: false };
    if (httpStatus >= 400) return { status: "request_rejected", httpStatus, safeToFailover: true };
    if (error?.name === "AbortError") return { status: "timeout", safeToFailover: false };
    if (/invalid response|request failed|provider returned an error/i.test(message)) return { status: "provider_error", safeToFailover: false };
    return { status: "network_error", safeToFailover: false };
}

export function isSafeProviderFailoverError(error) {
    return classifyProviderError(error).safeToFailover === true;
}
