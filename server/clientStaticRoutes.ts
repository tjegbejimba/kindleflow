import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import { access } from "node:fs/promises";

export async function registerClientStaticRoutes(app: FastifyInstance, clientDist: string): Promise<void> {
  await access(clientDist);
  await app.register(fastifyStatic, {
    root: clientDist,
    prefix: "/",
    wildcard: false
  });
  app.setNotFoundHandler(async (_request, reply) => {
    return reply.sendFile("index.html");
  });
}
