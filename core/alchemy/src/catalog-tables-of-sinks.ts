// catalog-tables-of-sinks.ts — THE TABLES THAT AN OLDER STACK'S SINKS WROTE, AS A RESOURCE THAT A
// DEPLOY ONLY DELETES. A catalog sink made its own Iceberg table, and R2 keeps a catalog's tables
// when the catalog is turned off and when its bucket is deleted. The stack no longer declares this
// resource: this provider stays so upgrading or destroying an older stack deletes its pipelines
// and sinks first, drops these tables here, and then turns the catalog off.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as v from "valibot";

type CatalogTablesOfSinks = Resource<
  "Iterate.CatalogTablesOfSinks",
  {
    /** The data catalog's Iceberg address and its id (`Cloudflare.R2.DataCatalog`'s outputs). */
    catalogUri: string;
    catalogId: string;
    /** An API token that may write the catalog. */
    token: Redacted.Redacted<string>;
    /** The Iceberg namespace of the tables, and each table's name. */
    namespace: string;
    tables: string[];
  },
  { namespace: string },
  never,
  Cloudflare.Providers
>;
const CatalogTablesOfSinks = Resource<CatalogTablesOfSinks>("Iterate.CatalogTablesOfSinks");

/** The Iceberg REST catalog's list of a namespace's tables. */
const TablesOfNamespace = v.object({ identifiers: v.array(v.object({ name: v.string() })) });

export const CatalogTablesOfSinksProvider = () =>
  Provider.succeed(CatalogTablesOfSinks, {
    // no program declares the resource: only a row of an earlier deploy can reach this provider
    reconcile: () =>
      Effect.die("Iterate.CatalogTablesOfSinks is retired: the stack declares no telemetry tables"),
    delete: Effect.fn(function* ({ olds }) {
      const http = yield* HttpClient.HttpClient;
      const namespace = `${olds.catalogUri}/v1/${olds.catalogId}/namespaces/${olds.namespace}`;
      const catalog = (method: "GET" | "DELETE", url: string) =>
        http.execute(
          HttpClientRequest.make(method)(url, {
            headers: { authorization: `Bearer ${Redacted.value(olds.token)}` },
          }),
        );
      // Listed first: the catalog answers a drop of a table that is not there with a 403, which
      // also means "not allowed". A namespace that is not there (404) holds no table.
      const listed = yield* catalog("GET", `${namespace}/tables`);
      if (listed.status === 404) return;
      const tables = v.safeParse(TablesOfNamespace, listed.status === 200 && (yield* listed.json));
      if (!tables.success)
        return yield* Effect.die(
          `Cloudflare's data catalog did not list the tables of ${namespace} (${listed.status}): ${(yield* listed.text).slice(0, 300)}`,
        );
      const there = tables.output.identifiers.map(({ name }) => name);
      // each table of the sinks, then the namespace when it holds no other table
      for (const url of [
        ...olds.tables
          .filter((table) => there.includes(table))
          .map((table) => `${namespace}/tables/${table}`),
        ...(there.every((table) => olds.tables.includes(table)) ? [namespace] : []),
      ]) {
        const gone = yield* catalog("DELETE", url);
        if (gone.status >= 300 && gone.status !== 404)
          return yield* Effect.die(
            `Cloudflare's data catalog did not drop ${url} (${gone.status}): ${(yield* gone.text).slice(0, 300)}`,
          );
      }
    }),
  });
