// Preview tab: stored rows read straight from the collection (BigQuery tabledata.list) — no query
// job, nothing written. Pages by _id order; pageToken is the last _id of the previous page.
import { BSON } from "mongodb";
const { EJSON } = BSON;
import { mongo } from "./mongo.js";
import { plainRow } from "./values.js";

export async function previewRows(dbName, collName, { pageToken = null, maxResults = 50, selectedFields = [] } = {}) {
  const coll = (await mongo()).db(dbName).collection(collName);
  const filter = pageToken ? { _id: { $gt: EJSON.parse(Buffer.from(pageToken, "base64url").toString("utf8")) } } : {};
  const projection = selectedFields.length ? Object.fromEntries(selectedFields.map((f) => [f, 1])) : undefined;
  const size = Math.min(Math.max(1, maxResults), 500);
  const docs = await coll.find(filter, { projection, sort: { _id: 1 }, limit: size + 1, maxTimeMS: 30_000 }).toArray();
  const more = docs.length > size;
  const page = docs.slice(0, size);
  const last = page[page.length - 1];
  return {
    rows: page.map(plainRow),
    totalRows: await coll.estimatedDocumentCount(),
    nextPageToken: more && last ? Buffer.from(EJSON.stringify(last._id)).toString("base64url") : null,
  };
}
