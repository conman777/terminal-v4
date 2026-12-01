function waitText(seconds) {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** The message to show for a refused sign-in request, naming the wait when the server asked for one. */
export function signInRefusalMessage(response, data, fallback) {
  if (typeof data?.error === 'string' && data.error) return data.error;
  if (response?.status === 429) {
    const seconds = Math.ceil(Number(response.headers?.get?.('Retry-After')));
    return Number.isFinite(seconds) && seconds > 0
      ? `Too many sign-in attempts. Try again in ${waitText(seconds)}.`
      : 'Too many sign-in attempts. Try again later.';
  }
  return fallback;
}
