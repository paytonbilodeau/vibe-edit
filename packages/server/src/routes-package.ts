import type { Hono } from "hono";
import type { RouteDeps } from "./extensions.js";
import { BriefStore, requests } from "./packaging/brief.js";

export function register(app: Hono, { ctx, project, body }: RouteDeps): void {
  const store = new BriefStore(ctx.paths.home, project);
  app.post("/api/package/create", async c => c.json(await store.create(requests.create.parse(await body(c)))));
  app.post("/api/package/list", async c => {
    requests.list.parse(await body(c));
    return c.json(await store.list());
  });
  app.post("/api/package/get", async c => c.json(await store.get(requests.get.parse(await body(c)))));
  app.post("/api/package/update", async c => c.json(await store.update(requests.update.parse(await body(c)))));
  app.post("/api/package/image", async c => c.json(await store.image(requests.image.parse(await body(c)))));
  app.post("/api/package/annotate", async c => c.json(await store.annotate(requests.annotate.parse(await body(c)))));
  app.post("/api/package/resolve", async c => c.json(await store.resolve(requests.resolve.parse(await body(c)))));
  app.post("/api/package/compare", async c => c.json(await store.compare(requests.compare.parse(await body(c)))));
}
