// Validates every built-in document (and sample input values for the shortcut writes) against Shopify's
// official schema. Needs spec/ from build.py.   node check-fixed.mjs
import { readFileSync, existsSync } from "node:fs";
import { buildClientSchema, parse, validate } from "graphql";
import { getVariableValues } from "graphql/execution/values";
import { FIXED_QUERIES } from "./src/worker.js";
import { SHORTCUT_QUERIES, productUpdateDoc, collectionCreateInput, discountInput } from "./src/shortcuts.js";

if (!existsSync("spec/admin-2026-10.json")) {
  console.log("Schema check skipped: run `python build.py` first to download Shopify's schema into spec/.");
  process.exit(0);
}
const schema = buildClientSchema(JSON.parse(readFileSync("spec/admin-2026-10.json", "utf8")).data, { assumeValid: true });
let bad = 0;

function check(name, query, variables) {
  const doc = parse(query);
  const errs = validate(schema, doc).map((e) => e.message);
  if (variables) {
    const op = doc.definitions.find((d) => d.kind === "OperationDefinition");
    const r = getVariableValues(schema, op.variableDefinitions || [], variables);
    if (r.errors) errs.push(...r.errors.map((e) => e.message));
  }
  console.log(name.padEnd(34), errs.length ? "INVALID: " + errs.join(" | ") : "valid");
  bad += errs.length;
}

for (const [name, q] of Object.entries(FIXED_QUERIES)) check(name, q);
for (const [name, q] of Object.entries(SHORTCUT_QUERIES)) check(name, q);

// sample inputs for every shortcut write, built by the same code the Worker uses
const manual = collectionCreateInput({ title: "Summer", descriptionHtml: "<p>x</p>", image: { url: "https://x.example/a.jpg", altText: "a" }, sortOrder: "BEST_SELLING", productIds: ["gid://shopify/Product/1"] }, "PKR");
check("collectionCreate (manual)", SHORTCUT_QUERIES.COLLECTION_CREATE, { collection: manual.input });
const rules = [
  { column: "TAG", relation: "EQUALS", condition: "sale" },
  { column: "TAG", relation: "NOT_EQUALS", condition: "old" },
  { column: "TITLE", relation: "NOT_CONTAINS", condition: "x" },
  { column: "TYPE", relation: "STARTS_WITH", condition: "Shirt" },
  { column: "VENDOR", relation: "EQUALS", condition: "Nike" },
  { column: "VARIANT_PRICE", relation: "LESS_THAN", condition: "500" },
  { column: "VARIANT_INVENTORY", relation: "GREATER_THAN", condition: "0" },
];
const smart = collectionCreateInput({ title: "Smart", ruleSet: { appliedDisjunctively: true, rules } }, "PKR");
check("collectionCreate (smart, all rules)", SHORTCUT_QUERIES.COLLECTION_CREATE, { collection: smart.input });
check("collectionUpdate", SHORTCUT_QUERIES.COLLECTION_UPDATE, { collection: { id: "gid://shopify/Collection/1", title: "t", sortOrder: "MANUAL", image: { src: "https://x.example/a.jpg" } } });
check("publishablePublish", SHORTCUT_QUERIES.PUBLISH, { id: "gid://shopify/Collection/1", input: [{ publicationId: "gid://shopify/Publication/1" }] });
const pu = productUpdateDoc([{ id: "gid://shopify/Product/1", status: "DRAFT" }, { id: "gid://shopify/Product/2", collectionsToJoin: ["gid://shopify/Collection/1"] }]);
check("productUpdate (aliased)", pu.query, pu.variables);
for (const [label, a, seg] of [
  ["discount (all, products, min amount)", { title: "T", code: "C", percentage: 15, startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-31T00:00:00Z", productIds: ["gid://shopify/Product/1"], customerEligibility: "all_customers", minimumPurchaseAmount: 2000 }, null],
  ["discount (segment, collection, min qty)", { title: "T", code: "C", percentage: 10, startsAt: "2026-12-01T00:00:00Z", collectionId: "gid://shopify/Collection/1", minimumQuantity: 2 }, ["gid://shopify/Segment/1"]],
  ["discount (everything)", { title: "T", code: "C", percentage: 5, startsAt: "2026-12-01T00:00:00Z", customerEligibility: "all_customers" }, null],
]) {
  check(label, SHORTCUT_QUERIES.DISCOUNT_CREATE, { basicCodeDiscount: discountInput(a, seg).input });
}
check("inventorySetQuantities", SHORTCUT_QUERIES.INVENTORY_SET, {
  input: { name: "available", reason: "correction", quantities: [{ inventoryItemId: "gid://shopify/InventoryItem/1", locationId: "gid://shopify/Location/1", quantity: 5, changeFromQuantity: 3 }] },
});

process.exit(bad ? 1 : 0);
