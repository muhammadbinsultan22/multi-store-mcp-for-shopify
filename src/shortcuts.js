// Shortcut tools copied from Shopify's official MCP (create-collection, update-collection, add-to-collection,
// bulk-update-product-status, create-discount, set-inventory, get_uploaded_files). Each one builds a fixed
// GraphQL document from the tool's arguments; worker.js runs every write document through the same checks as
// graphql_mutation (agent policy, store switches), so a shortcut can never do more than graphql_mutation could.
//
// API 2026-10 note: collections are built from "sources". The official tools' simple rules
// (column / relation / condition) are translated here for TAG, TITLE, TYPE, VENDOR, VARIANT_PRICE and
// VARIANT_INVENTORY; other columns must go through graphql_mutation.

const W = (title, destructive = false) => ({ title, readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: true });
const RO = (title) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });

const GID = (kind) => ({ type: "string", pattern: `^gid:\\/\\/shopify\\/${kind}\\/\\d+$`, description: `${kind} GID, e.g. gid://shopify/${kind}/123` });
const RULES_SCHEMA = {
  type: "object",
  description: "Rules for a smart collection (official columns TAG, TITLE, TYPE, VENDOR, VARIANT_PRICE, VARIANT_INVENTORY).",
  properties: {
    appliedDisjunctively: { type: "boolean", description: "true = products match ANY rule (OR), false = ALL rules (AND)" },
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          column: { type: "string", enum: ["TAG", "TITLE", "TYPE", "VENDOR", "VARIANT_PRICE", "VARIANT_INVENTORY"] },
          relation: { type: "string", enum: ["EQUALS", "NOT_EQUALS", "CONTAINS", "NOT_CONTAINS", "STARTS_WITH", "ENDS_WITH", "GREATER_THAN", "LESS_THAN"] },
          condition: { type: "string", description: 'The value to match, e.g. "sale", "Nike", "50"' },
        },
        required: ["column", "relation", "condition"],
      },
    },
  },
  required: ["appliedDisjunctively", "rules"],
};
const IMAGE_SCHEMA = {
  type: "object",
  description: "Collection image: a publicly accessible HTTPS URL (local files are not supported).",
  properties: { url: { type: "string" }, altText: { type: "string" } },
  required: ["url"],
};

export const SHORTCUT_READ_TOOLS = [
  {
    name: "get_uploaded_files",
    description:
      "List files in the client's store Files (Content → Files), newest first, with each file's URL. Filter by `since` (ISO date-time: files created at or after it) and/or a Shopify search query on the official file filters (filename, media_type, status, created_at, used_in, product_id…).",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "string", description: "ISO 8601 date-time; only files created at or after it." },
        search_query: { type: "string", maxLength: 500, description: "Shopify search syntax, e.g. media_type:IMAGE filename:banner*" },
        first: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        after: { type: "string", description: "endCursor from the previous page." },
      },
    },
    annotations: RO("get uploaded files"),
  },
];

export const SHORTCUT_WRITE_TOOLS = [
  {
    name: "create_collection",
    description:
      "Create a collection in the client's store and publish it to the Online Store. Manual collection: pass productIds. Smart collection: pass ruleSet (columns TAG, TITLE, TYPE, VENDOR, VARIANT_PRICE, VARIANT_INVENTORY; relations EQUALS, NOT_EQUALS, CONTAINS, NOT_CONTAINS, STARTS_WITH, ENDS_WITH, GREATER_THAN, LESS_THAN). productIds and ruleSet are mutually exclusive. Images must be public HTTPS URLs. Other rule types: use graphql_mutation (collectionCreate with sources).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        descriptionHtml: { type: "string" },
        image: IMAGE_SCHEMA,
        productIds: { type: "array", items: GID("Product"), description: "Products for a manual collection. Mutually exclusive with ruleSet." },
        ruleSet: RULES_SCHEMA,
        sortOrder: { type: "string", enum: ["ALPHA_ASC", "ALPHA_DESC", "BEST_SELLING", "CREATED", "CREATED_DESC", "MANUAL", "PRICE_ASC", "PRICE_DESC"] },
      },
      required: ["title"],
    },
    annotations: W("create collection"),
  },
  {
    name: "update_collection",
    description:
      "Update an existing collection's title, description, image or sort order. To change a smart collection's rules, use graphql_mutation (collectionUpdate with sourcesToUpdate): in API 2026-10 rules live in the collection's sources.",
    inputSchema: {
      type: "object",
      properties: {
        id: GID("Collection"),
        title: { type: "string" },
        descriptionHtml: { type: "string" },
        image: IMAGE_SCHEMA,
        sortOrder: { type: "string", enum: ["ALPHA_ASC", "ALPHA_DESC", "BEST_SELLING", "CREATED", "CREATED_DESC", "MANUAL", "PRICE_ASC", "PRICE_DESC"] },
      },
      required: ["id"],
    },
    annotations: W("update collection"),
  },
  {
    name: "add_to_collection",
    description: "Add one or more products to a manual collection. Find the collection's GID with search_collections first. Up to 50 products per call.",
    inputSchema: {
      type: "object",
      properties: { collectionId: GID("Collection"), productIds: { type: "array", items: GID("Product"), minItems: 1, maxItems: 50 } },
      required: ["collectionId", "productIds"],
    },
    annotations: W("add to collection"),
  },
  {
    name: "bulk_update_product_status",
    description:
      "Set the status (ACTIVE, DRAFT or ARCHIVED) of many products at once: a list of product GIDs (up to 50), or a collectionId (its first 50 products). Each product is updated separately, so some can fail while others succeed.",
    inputSchema: {
      type: "object",
      properties: {
        productIds: { type: "array", items: GID("Product"), maxItems: 50 },
        collectionId: GID("Collection"),
        status: { type: "string", enum: ["ACTIVE", "DRAFT", "ARCHIVED"] },
      },
      required: ["status"],
    },
    annotations: W("bulk update product status", true),
  },
  {
    name: "create_discount",
    description:
      "Create a percentage discount code. Scope: productIds (up to 50), or collectionId, or neither for every product (mutually exclusive). Before calling, get from the person when it starts (startsAt, ISO 8601) and who may use it: customerEligibility \"all_customers\", or customerSegments (names of segments on this store). If they want segments and you do not know the names, call with startsAt and neither eligibility field: nothing is created and the store's segment names come back. Optional: endsAt, minimumPurchaseAmount or minimumQuantity (not both).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        code: { type: "string" },
        percentage: { type: "number", minimum: 1, maximum: 100 },
        startsAt: { type: "string", description: "ISO 8601 start; ask the person, never guess." },
        endsAt: { type: "string" },
        productIds: { type: "array", items: GID("Product"), minItems: 1, maxItems: 50 },
        collectionId: GID("Collection"),
        customerEligibility: { type: "string", enum: ["all_customers"] },
        customerSegments: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 25 },
        minimumPurchaseAmount: { type: "number", exclusiveMinimum: 0 },
        minimumQuantity: { type: "integer", minimum: 1 },
      },
      required: ["title", "code", "percentage"],
    },
    annotations: W("create discount"),
  },
  {
    name: "set_inventory",
    description:
      "Set the available quantity of one inventory item at one location. Read inventoryItemId, locationId and the current available quantity with graphql_query first, and pass that current quantity as compareQuantity: the update fails safely if stock changed since the read.",
    inputSchema: {
      type: "object",
      properties: {
        inventoryItemId: GID("InventoryItem"),
        locationId: GID("Location"),
        quantity: { type: "integer" },
        compareQuantity: { type: "integer", description: "The current available quantity you read." },
        reason: {
          type: "string",
          default: "correction",
          enum: ["correction", "cycle_count_available", "damaged", "movement_created", "movement_updated", "movement_received", "movement_canceled", "other", "promotion", "quality_control", "received", "reservation_created", "reservation_deleted", "reservation_updated", "restock", "safety_stock", "shrinkage"],
        },
      },
      required: ["inventoryItemId", "locationId", "quantity", "compareQuantity"],
    },
    annotations: W("set inventory", true),
  },
];

// ---------- documents ----------
export const SHORTCUT_QUERIES = {
  FILES: `query($first: Int!, $after: String, $query: String) {
  files(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
    nodes { id alt createdAt fileStatus
      ... on MediaImage { image { url width height } }
      ... on GenericFile { url mimeType }
      ... on Video { sources { url mimeType } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`,
  SHOP_CURRENCY: `query { shop { currencyCode } }`,
  ONLINE_STORE: `query { publications(first: 50) { nodes { id name } } }`,
  SEGMENTS: `query { segments(first: 100) { nodes { id name } } }`,
  COLLECTION_PRODUCTS: `query($id: ID!) { collection(id: $id) { products(first: 50) { nodes { id } } } }`,
  COLLECTION_CREATE: `mutation($collection: CollectionCreateInput!) { collectionCreate(collection: $collection) { collection { id title handle } userErrors { field message } } }`,
  PUBLISH: `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
  COLLECTION_UPDATE: `mutation($collection: CollectionUpdateInput!) { collectionUpdate(collection: $collection) { collection { id title handle } userErrors { field message } } }`,
  DISCOUNT_CREATE: `mutation($basicCodeDiscount: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) { codeDiscountNode { id } userErrors { field message } } }`,
  INVENTORY_SET: `mutation($input: InventorySetQuantitiesInput!) { inventorySetQuantities(input: $input) { inventoryAdjustmentGroup { reason changes { name delta quantityAfterChange } } userErrors { field message } } }`,
};

// one productUpdate per product, as aliases in ONE document (each aliased write succeeds or fails on its own)
export function productUpdateDoc(updates) {
  const vars = updates.map((_, i) => `$p${i}: ProductUpdateInput!`).join(", ");
  const fields = updates.map((_, i) => `p${i}: productUpdate(product: $p${i}) { product { id status } userErrors { field message } }`).join("\n  ");
  const variables = Object.fromEntries(updates.map((u, i) => [`p${i}`, u]));
  return { query: `mutation(${vars}) {\n  ${fields}\n}`, variables };
}

const TEXT_REL = { EQUALS: "EQUALS", NOT_EQUALS: "NOT_EQUALS", CONTAINS: "CONTAINS", NOT_CONTAINS: "DOES_NOT_CONTAIN", STARTS_WITH: "STARTS_WITH", ENDS_WITH: "ENDS_WITH" };
const TAG_REL = { EQUALS: "TAGGED_WITH", NOT_EQUALS: "NOT_TAGGED_WITH" };
const PRICE_REL = { EQUALS: "EQUALS", NOT_EQUALS: "NOT_EQUALS", GREATER_THAN: "GREATER_THAN", LESS_THAN: "LESS_THAN" };
const INV_REL = { EQUALS: "EQUALS", GREATER_THAN: "GREATER_THAN", LESS_THAN: "LESS_THAN" };

// Official rule (column/relation/condition) → API 2026-10 inclusion condition. Returns { condition } or { error }.
export function ruleToCondition(rule, currencyCode) {
  const { column, relation, condition } = rule || {};
  const bad = () => ({ error: `Rule ${column} ${relation} is not supported by this shortcut. Use graphql_mutation (collectionCreate with sources) for it.` });
  const text = (key, map) => (map[relation] ? { condition: { [key]: { relation: map[relation], values: [String(condition)], matchType: "ANY" } } } : bad());
  switch (column) {
    case "TAG":
      return text("productTag", TAG_REL);
    case "TITLE":
      return text("productTitle", TEXT_REL);
    case "TYPE":
      return text("productType", TEXT_REL);
    case "VENDOR":
      return text("productVendor", TEXT_REL);
    case "VARIANT_PRICE":
      if (!PRICE_REL[relation] || !Number.isFinite(Number(condition))) return bad();
      return { condition: { variantPrice: { relation: PRICE_REL[relation], value: { amount: String(condition), currencyCode } } } };
    case "VARIANT_INVENTORY":
      if (!INV_REL[relation] || !Number.isInteger(Number(condition))) return bad();
      return { condition: { variantInventory: { relation: INV_REL[relation], value: Number(condition) } } };
    default:
      return bad();
  }
}

export function collectionCreateInput(args, currencyCode) {
  if (args.productIds && args.ruleSet) return { error: "productIds and ruleSet are mutually exclusive: pass one or neither." };
  const input = { title: args.title };
  if (args.descriptionHtml) input.descriptionHtml = args.descriptionHtml;
  if (args.image && args.image.url) input.image = { src: args.image.url, ...(args.image.altText ? { altText: args.image.altText } : {}) };
  if (args.sortOrder) input.sortOrder = args.sortOrder;
  if (Array.isArray(args.productIds) && args.productIds.length) {
    input.sources = [{ source: { title: "Products", inclusion: { selections: args.productIds.map((productId) => ({ productId })) } } }];
  } else if (args.ruleSet) {
    const conditions = [];
    for (const rule of args.ruleSet.rules || []) {
      const c = ruleToCondition(rule, currencyCode);
      if (c.error) return c;
      conditions.push(c.condition);
    }
    if (!conditions.length) return { error: "ruleSet needs at least one rule." };
    input.sources = [{ source: { title: "Rules", inclusion: { matchType: args.ruleSet.appliedDisjunctively ? "ANY" : "ALL", conditions } } }];
  }
  return { input };
}

export function discountInput(args, segmentIds) {
  if (args.productIds && args.collectionId) return { error: "productIds and collectionId are mutually exclusive: pass one or neither." };
  if (args.minimumPurchaseAmount && args.minimumQuantity) return { error: "minimumPurchaseAmount and minimumQuantity are mutually exclusive." };
  if (args.customerEligibility && args.customerSegments) return { error: "customerEligibility and customerSegments are mutually exclusive." };
  const pct = Number(args.percentage);
  if (!(pct >= 1 && pct <= 100)) return { error: "percentage must be between 1 and 100." };
  const items = args.productIds
    ? { products: { productsToAdd: args.productIds } }
    : args.collectionId
      ? { collections: { add: [args.collectionId] } }
      : { all: true };
  const input = {
    title: args.title,
    code: args.code,
    startsAt: args.startsAt,
    customerGets: { value: { percentage: pct / 100 }, items },
    context: segmentIds ? { customerSegments: { add: segmentIds } } : { all: "ALL" },
  };
  if (args.endsAt) input.endsAt = args.endsAt;
  if (args.minimumPurchaseAmount) input.minimumRequirement = { subtotal: { greaterThanOrEqualToSubtotal: String(args.minimumPurchaseAmount) } };
  if (args.minimumQuantity) input.minimumRequirement = { quantity: { greaterThanOrEqualToQuantity: String(args.minimumQuantity) } };
  return { input };
}
