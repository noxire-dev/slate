// The website at http://localhost:4322/, after `bun run site`. Python's http.server drops requests when a page asks for this many files.
Bun.serve({
  port: 4322,
  hostname: "127.0.0.1",
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const file = Bun.file(new URL(`../site${path.endsWith("/") ? `${path}index.html` : path}`, import.meta.url));
    return (await file.exists()) ? new Response(file, { headers: { "cache-control": "no-store" } }) : new Response("Not found", { status: 404 });
  },
});
console.log("http://localhost:4322/");
