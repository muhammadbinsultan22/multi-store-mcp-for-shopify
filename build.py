"""Build the Shopify read-only MCP Worker.

1. Downloads Shopify's official Admin GraphQL schema for API_VERSION from shopify.dev's public
   docs endpoint (no store, no key) into spec/admin-<version>.json. Skipped when the file exists;
   pass --refresh to download again.
2. Writes src/catalog.json: every read query (QueryRoot field) with its official arguments,
   filters and description, and every type's fields, input fields and enum values. The Worker
   serves the graphql_schema tool from this file and checks every query's top-level field against it.
   It also lists every write mutation with its arguments, for graphql_schema operation 'mutation'
   and to check graphql_mutation calls. Whether writes may run is decided by the Worker's switches.

Run:  python build.py            (then: npm install, node test.mjs, npx wrangler deploy)
"""
import json
import os
import re
import sys
import urllib.request

API_VERSION = "2026-10"
SPEC = f"spec/admin-{API_VERSION}.json"
OUT = "src/catalog.json"
ENDPOINT = f"https://shopify.dev/admin-graphql-direct-proxy/{API_VERSION}"

TYPE_REF = "kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }"
INTROSPECTION = (
    "query { __schema { queryType { name } mutationType { name } types { kind name description "
    "fields(includeDeprecated: true) { name description isDeprecated deprecationReason "
    f"args {{ name description defaultValue type {{ {TYPE_REF} }} }} type {{ {TYPE_REF} }} }} "
    f"inputFields {{ name description type {{ {TYPE_REF} }} }} "
    "enumValues(includeDeprecated: true) { name isDeprecated } "
    "possibleTypes { name } interfaces { name } } } }"
)


def download():
    req = urllib.request.Request(
        ENDPOINT,
        data=json.dumps({"query": INTROSPECTION}).encode(),
        headers={"content-type": "application/json", "user-agent": "schema-build"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        data = json.load(r)
    if "data" not in data:
        sys.exit(f"Schema download failed: {str(data)[:500]}")
    os.makedirs("spec", exist_ok=True)
    with open(SPEC, "w", encoding="utf-8") as f:
        json.dump(data, f)
    print(f"downloaded {SPEC}")


def tstr(t):
    if t is None:
        return "?"
    if t["kind"] == "NON_NULL":
        return tstr(t["ofType"]) + "!"
    if t["kind"] == "LIST":
        return "[" + tstr(t["ofType"]) + "]"
    return t["name"] or "?"


def short(text, n):
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= n else text[: n - 1] + "…"


FILTER_ROW = re.compile(r"^\|\s*([A-Za-z_][\w.{}]*)\s*\|\s*([\w]+)\s*\|", re.M)


def filters_from(desc):
    """Official filter names from a `query` argument's description table."""
    out = []
    for m in FILTER_ROW.finditer(desc or ""):
        name, typ = m.group(1), m.group(2)
        if name == "name" and typ == "type":  # the table header
            continue
        out.append(name)
    return out


def main():
    if "--refresh" in sys.argv or not os.path.exists(SPEC):
        download()
    schema = json.load(open(SPEC, encoding="utf-8"))["data"]["__schema"]
    types = {t["name"]: t for t in schema["types"]}
    root = types[schema["queryType"]["name"]]

    queries = {}
    for f in root["fields"]:
        args = []
        filters = []
        for a in f["args"]:
            if a["name"] == "query":
                filters = filters_from(a["description"])
            args.append({"name": a["name"], "type": tstr(a["type"]), "description": short(a["description"], 300)})
        q = {"description": short(f["description"], 600), "type": tstr(f["type"]), "args": args}
        if filters:
            q["filters"] = filters
            # keep the full filter table: it is Shopify's official list of filter fields and values
            q["filterHelp"] = next(a["description"] for a in f["args"] if a["name"] == "query")
        if f["isDeprecated"]:
            q["deprecated"] = f["deprecationReason"] or True
        queries[f["name"]] = q

    mroot = types[schema["mutationType"]["name"]] if schema.get("mutationType") else {"fields": []}
    mutations = {}
    for f in mroot["fields"]:
        m = {
            "description": short(f["description"], 400),
            "type": tstr(f["type"]),
            "args": [{"name": a["name"], "type": tstr(a["type"])} for a in f["args"]],
        }
        if f["isDeprecated"]:
            m["deprecated"] = f["deprecationReason"] or True
        mutations[f["name"]] = m

    out_types = {}
    for t in schema["types"]:
        name = t["name"]
        if name.startswith("__") or name in (root["name"], schema.get("mutationType", {}).get("name")):
            continue
        # input types that only feed mutations are still kept: queries use some of them too
        e = {"kind": t["kind"], "description": short(t["description"], 200)}
        if t.get("fields"):
            e["fields"] = [
                {
                    "name": f["name"],
                    "type": tstr(f["type"]),
                    **({"args": [f"{a['name']}: {tstr(a['type'])}" for a in f["args"]]} if f["args"] else {}),
                    **({"deprecated": True} if f["isDeprecated"] else {}),
                }
                for f in t["fields"]
            ]
        if t.get("inputFields"):
            e["inputFields"] = [{"name": f["name"], "type": tstr(f["type"])} for f in t["inputFields"]]
        if t.get("enumValues"):
            e["enumValues"] = [v["name"] for v in t["enumValues"] if not v["isDeprecated"]]
        if t.get("possibleTypes"):
            e["possibleTypes"] = [p["name"] for p in t["possibleTypes"]]
        out_types[name] = e

    catalog = {"apiVersion": API_VERSION, "queries": queries, "mutations": mutations, "types": out_types}
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(catalog, f, separators=(",", ":"), ensure_ascii=False)
    live = [n for n, q in queries.items() if "deprecated" not in q]
    print(
        f"{OUT}: {len(queries)} read queries ({len(live)} current), "
        f"{sum(len(q.get('filters', [])) for q in queries.values())} official filters, "
        f"{len(mutations)} write mutations, {len(out_types)} types, {os.path.getsize(OUT) // 1024} KB"
    )


if __name__ == "__main__":
    main()
