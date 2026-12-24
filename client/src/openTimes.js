// Ask the server for open days or times. Throws an Error whose message can be
// shown to the user: "could not check" must not look like "nothing available".
export async function fetchOpenTimes(url, body, send = fetch) {
  let res
  try {
    res = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  } catch {
    throw new Error('Could not reach the server. Please check your connection and try again.')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Could not check open times. Please try again.')
  return data
}
