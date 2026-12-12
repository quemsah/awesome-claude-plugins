export type FetchTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
