/**
 * The schema registry routes: listing built-in and registered schemas,
 * looking up a schema version by `name@version`, and registering new
 * immutable schema versions (requiring `manage` at `*`).
 */
import {
  HttpError,
  type Caller,
  type Protocol,
  type ProtocolMethods,
  type SelfCaller,
} from "@vercel/board";
import { checkDefinition, parseSchemaId } from "@vercel/board/schemas";
import { accessOf } from "./events.ts";
import {
  isBuiltInSchemaName,
  SCHEMAS_MAX,
  type SchemasStore,
} from "../store/schemas-store.ts";

const SCHEMA_NAME = /^[a-z][a-z0-9._-]{0,79}$/;
const SCHEMA_VERSION_MAX = 99_999;
const SCHEMA_DESCRIPTION_MAX = 2_000;
const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type SchemasRoutes = Pick<
  ProtocolMethods,
  "schemas" | "schema" | "createSchema"
>;

function actorIdOf(caller: Caller): string {
  if ("identity" in caller) return caller.identity.actor.id;
  return selfActorId(caller);
}

function selfActorId(caller: SelfCaller): string {
  const via = caller.origin.via;
  if (via?.kind === "watcher") return `board:watch:${caller.self}`;
  if (via?.kind === "middleware") return "board:middleware";
  if (via?.kind === "engine") return "board:sync";
  if (caller.self === null) return "board:client";
  if (!PROFILE_ID.test(caller.self)) {
    throw new HttpError(
      400,
      "invalid_request",
      `as: profiles use lowercase letters, numbers, - and _, got: ${caller.self}`,
    );
  }
  return `board:client:${caller.self}`;
}

/** Validates message blocks against `schemasStore`, throwing `HttpError(400)` on refusal. */
export function assertValidBlocks(
  schemasStore: SchemasStore,
  text: string,
): void {
  const checked = schemasStore.validateBlocks(text);
  if (!checked.ok) {
    throw new HttpError(400, checked.code, checked.message);
  }
}

export function createSchemasRoutes(schemasStore: SchemasStore): SchemasRoutes {
  return {
    async schemas(caller): Promise<Protocol["schemas"]["output"]> {
      accessOf(caller);
      return { schemas: schemasStore.list() };
    },

    async schema(caller, { id }): Promise<Protocol["schema"]["output"]> {
      accessOf(caller);
      if (parseSchemaId(id) === null) {
        throw new HttpError(
          400,
          "invalid_schema_id",
          `${id} doesn't name a schema: one is name@version, like sandbox@1`,
        );
      }
      const found = schemasStore.get(id);
      if (found === null) {
        throw new HttpError(404, "schema_not_found", `schema not found: ${id}`);
      }
      return { schema: found };
    },

    async createSchema(
      caller,
      input,
    ): Promise<Protocol["createSchema"]["output"]> {
      const access = accessOf(caller);
      if (!access.at("manage", "*")) {
        throw new HttpError(
          403,
          "forbidden",
          "this token can't register schemas: it needs manage at *",
        );
      }
      if (!SCHEMA_NAME.test(input.name)) {
        throw new HttpError(
          400,
          "invalid_request",
          "name: a schema name is up to 80 lowercase letters, numbers, and ._-, starting with a letter",
        );
      }
      if (
        !Number.isSafeInteger(input.version) ||
        input.version < 1 ||
        input.version > SCHEMA_VERSION_MAX
      ) {
        throw new HttpError(
          400,
          "invalid_request",
          `version: a schema version is between 1 and ${SCHEMA_VERSION_MAX.toLocaleString("en-US")}`,
        );
      }
      if (
        input.description !== undefined &&
        input.description.length > SCHEMA_DESCRIPTION_MAX
      ) {
        throw new HttpError(
          400,
          "invalid_request",
          `description: a schema description is at most ${SCHEMA_DESCRIPTION_MAX.toLocaleString("en-US")} characters`,
        );
      }
      if (isBuiltInSchemaName(input.name)) {
        throw new HttpError(
          409,
          "reserved_schema",
          `${input.name} is a built-in schema: register yours under another name`,
        );
      }
      const problem = checkDefinition(input.schema);
      if (problem !== null) {
        throw new HttpError(400, "invalid_schema", problem);
      }

      const created = schemasStore.create({
        name: input.name,
        version: input.version,
        description: input.description ?? null,
        schema: input.schema,
        by: actorIdOf(caller),
      });
      if (!created.ok) {
        if (created.code === "schema_immutable") {
          throw new HttpError(
            409,
            "schema_immutable",
            `${input.name}@${input.version} is registered with another ${created.differs}, and a version never changes: register a new version`,
          );
        }
        throw new HttpError(
          400,
          "too_many_schemas",
          `a board registers at most ${SCHEMAS_MAX} schema versions`,
        );
      }
      return { schema: created.schema, created: created.created };
    },
  } satisfies SchemasRoutes;
}
