import { isPublicRoutableHost } from "@better-auth/core/utils/host";

// With CIMD, a client_id is a URL, and OUR server fetches it. That is a classic
// way to trick a server into calling places it should not (SSRF). Better Auth
// ships a safe fetcher for Node.js only, and asks other runtimes to provide the
// same guarantees. This is ours for Workers:
//  - https only, and only public host names (no localhost, no IP addresses of
//    private networks, no .local/.internal names);
//  - never follow redirects (a public URL must not bounce us somewhere else);
//  - give up after 5 seconds.
// A Worker's fetch already goes out through Cloudflare to the public internet,
// so it cannot reach the private network a DNS trick would aim at.
export async function fetchClientMetadataDocument(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:" || url.username || url.password || !isPublicRoutableHost(url.hostname)) {
    throw new TypeError(`Refusing to fetch client metadata from ${url.origin}`);
  }
  const response = await fetch(url, { ...init, redirect: "manual", signal: init?.signal ?? AbortSignal.timeout(5_000) });
  if (response.status >= 300 && response.status < 400) {
    throw new TypeError("Client metadata documents must not redirect");
  }
  return response;
}
