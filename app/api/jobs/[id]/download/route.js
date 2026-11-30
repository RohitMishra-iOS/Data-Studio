import { handler } from "@/lib/http.js";
import { allResults, getJob } from "@/lib/jobs.js";
export const dynamic = "force-dynamic";

const cell = (v) => {
  if (v === null || v === undefined) return "";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const GET = handler(async (req, { params }) => {
  const job = await getJob(params.id);
  if (!job?.results) throw Object.assign(new Error("No results for job " + params.id), { status: 404 });
  const format = req.nextUrl.searchParams.get("format") === "json" ? "json" : "csv";
  const cols = job.results.columns;
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      if (format === "csv") ctrl.enqueue(enc.encode(cols.map(cell).join(",") + "\n"));
      else ctrl.enqueue(enc.encode("["));
      let first = true;
      for await (const r of allResults(params.id)) {
        if (format === "csv") ctrl.enqueue(enc.encode(cols.map((c) => cell(r[c])).join(",") + "\n"));
        else { ctrl.enqueue(enc.encode((first ? "\n" : ",\n") + JSON.stringify(Object.fromEntries(cols.map((c) => [c, r[c] ?? null]))))); first = false; }
      }
      if (format === "json") ctrl.enqueue(enc.encode("\n]\n"));
      ctrl.close();
    },
  });
  return new Response(stream, { headers: { "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json", "content-disposition": `attachment; filename="results-${params.id}.${format}"` } });
});
