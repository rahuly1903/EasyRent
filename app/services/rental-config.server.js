import prisma from "../db.server";
import { quantityFromVariantNode } from "../lib/rentable-quantity";
import {
  defaultRentalSettings,
  metafieldPayload,
  normalizeRentalSettings,
  rentalLinkFromTags,
} from "../lib/rental-settings";
import { linkedProductsToCsv, normalizeProductHandle, parseProductCsv } from "../lib/product-csv";
import { toProductGid } from "../lib/shopify-ids";
import { syncProductUnits, deactivateProductUnits } from "./rental-unit.server";

const RENT_FOR_NAME = /rent\s*for|duration/i;
const DAY_VALUE = /(\d+)\s*-?\s*days?/i;
const MAX_PRODUCTS = 50;
const METAFIELD_BATCH = 25;
const HANDLE_BATCH = 10;
const IMPORT_LIMIT = 1000;

const PRODUCTS_BY_ID = `#graphql
  query RentalProductsById($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Product {
        id
        title
        handle
        featuredImage {
          url
        }
        variants(first: 100) {
          nodes {
            id
            title
            selectedOptions {
              name
              value
            }
            rentableQuantity: metafield(key: "rentable_quantity") {
              jsonValue
            }
          }
        }
      }
    }
  }
`;

const SET_METAFIELDS = `#graphql
  mutation SetRentalSettings($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id }
      userErrors { field message }
    }
  }
`;

const DELETE_METAFIELDS = `#graphql
  mutation DeleteRentalSettings($metafields: [MetafieldIdentifierInput!]!) {
    metafieldsDelete(metafields: $metafields) {
      deletedMetafields { key ownerId }
      userErrors { field message }
    }
  }
`;

const RENT_TAGGED_PRODUCTS = `#graphql
  query RentTaggedProducts($cursor: String) {
    products(first: 50, after: $cursor, query: "tag:Rent status:active") {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        title
        handle
        tags
        featuredImage {
          url
        }
        variants(first: 100) {
          nodes {
            id
            title
            selectedOptions {
              name
              value
            }
            rentableQuantity: metafield(key: "rentable_quantity") {
              jsonValue
            }
          }
        }
      }
    }
  }
`;

export async function dashboardStats(shopId) {
  const now = new Date();
  const thirtyAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

  const [recent, bookingsThisMonth] = await Promise.all([
    prisma.booking.findMany({
      where: {
        shopId,
        status: { not: "cancelled" },
        createdAt: { gte: thirtyAgo },
      },
      select: {
        orderId: true,
        rentalUnit: { select: { productId: true } },
      },
    }),
    prisma.booking.count({
      where: {
        shopId,
        status: { not: "cancelled" },
        startDate: { gte: monthStart, lt: nextMonth },
      },
    }),
  ]);

  const orders = new Set(recent.map((row) => row.orderId).filter(Boolean));
  const products = new Set(recent.map((row) => row.rentalUnit?.productId).filter(Boolean));
  return {
    ordersMade: orders.size,
    productsBooked: products.size,
    bookingsThisMonth,
  };
}

export async function listLinkedProducts({ shopId, q, sort, page, pageSize }) {
  const query = String(q || "").trim();
  const where = {
    shopId,
    active: true,
    ...(query
      ? { productTitle: { contains: query, mode: "insensitive" } }
      : {}),
  };
  const orderBy =
    sort === "oldest"
      ? { updatedAt: "asc" }
      : sort === "title"
        ? { productTitle: "asc" }
        : { updatedAt: "desc" };
  const safePage = Math.max(1, Number(page) || 1);
  const take = Math.max(1, Number(pageSize) || 20);
  const [rows, total] = await Promise.all([
    prisma.productRentalConfig.findMany({
      where,
      orderBy,
      take,
      skip: (safePage - 1) * take,
    }),
    prisma.productRentalConfig.count({ where }),
  ]);
  return {
    rows,
    total,
    page: safePage,
    pageSize: take,
    totalPages: Math.max(1, Math.ceil(total / take)),
  };
}

export async function configsForProducts(shopId, productIds) {
  const ids = uniqueProductIds(productIds);
  if (!ids.length) return [];
  return prisma.productRentalConfig.findMany({
    where: { shopId, productId: { in: ids } },
  });
}

export async function saveLinkedProducts({ admin, shopId, productIds, settings }) {
  const ids = uniqueProductIds(productIds);
  if (!ids.length) throw new Error("Select at least one product");
  if (ids.length > MAX_PRODUCTS) throw new Error(`Select up to ${MAX_PRODUCTS} products at a time`);
  const normalized = normalizeRentalSettings(settings);
  const products = await fetchProducts(admin, ids);
  if (!products.length) throw new Error("Selected products could not be loaded");

  const saved = [];
  for (const product of products) {
    const variants = product.variants?.nodes || [];
    const row = await prisma.productRentalConfig.upsert({
      where: { shopId_productId: { shopId, productId: product.id } },
      create: {
        shopId,
        productId: product.id,
        ...snapshot(product, variants),
        ...persistedSettings(normalized),
        active: true,
      },
      update: {
        ...snapshot(product, variants),
        ...persistedSettings(normalized),
        active: true,
      },
    });
    saved.push(row);
    await syncProductUnits({
      shopId,
      productId: product.id,
      productTitle: product.title,
      variants,
    });
  }

  await writeMetafields(admin, saved.map((row) => row.productId), normalized);
  return saved;
}

export async function linkRentTaggedProducts({ admin, shopId }) {
  const products = await fetchRentTaggedProducts(admin);
  return linkProductsWithTagRules({ admin, shopId, products });
}

export async function linkedProductsCsv(shopId) {
  const rows = await prisma.productRentalConfig.findMany({
    where: { shopId, active: true },
    select: { productTitle: true, productHandle: true },
    orderBy: { productTitle: "asc" },
  });
  return { csv: linkedProductsToCsv(rows), count: rows.length };
}

export async function importProductsByHandle({ admin, shopId, csv }) {
  const parsed = parseProductCsv(csv);
  if (!parsed.length) throw new Error("The CSV needs product title and handle columns");

  const handles = [];
  const seen = new Set();
  let missingHandle = 0;
  for (const row of parsed) {
    const handle = normalizeProductHandle(row.handle);
    if (!handle) {
      missingHandle += 1;
      continue;
    }
    if (seen.has(handle)) continue;
    seen.add(handle);
    handles.push(handle);
  }
  if (!handles.length) throw new Error("The CSV has no product handles");
  if (handles.length > IMPORT_LIMIT) throw new Error(`Import up to ${IMPORT_LIMIT} products at a time`);

  const products = await fetchProductsByHandles(admin, handles);
  const byHandle = new Map(
    products.filter((product) => product?.handle).map((product) => [product.handle.toLowerCase(), product]),
  );
  const missing = [];
  const skipped = [];
  const toLink = [];
  for (const handle of handles) {
    const product = byHandle.get(handle);
    if (!product) {
      missing.push(handle);
      continue;
    }
    if (!rentalLinkFromTags(product.tags)) {
      skipped.push(product.title || handle);
      continue;
    }
    toLink.push(product);
  }

  const counts = await linkProductsWithTagRules({ admin, shopId, products: toLink });
  return { ...counts, missing, skipped, missingHandle };
}

async function linkProductsWithTagRules({ admin, shopId, products }) {
  const rentProducts = [];
  const seen = new Set();
  for (const product of products) {
    if (!product?.id || seen.has(product.id)) continue;
    if (!rentalLinkFromTags(product.tags)) continue;
    seen.add(product.id);
    rentProducts.push(product);
  }

  const existing = await configsByProductId(
    shopId,
    rentProducts.map((product) => product.id),
  );
  const counts = {
    total: 0,
    linked: 0,
    updated: 0,
    readyToShip: 0,
    madeToOrder: 0,
    rentOnly: 0,
    both: 0,
  };
  const saved = [];

  for (const product of rentProducts) {
    const link = rentalLinkFromTags(product.tags);
    if (!link) continue;
    const current = existing.get(product.id);
    const base = current ? normalizeRentalSettings(current) : defaultRentalSettings();
    const settings = normalizeRentalSettings({
      ...base,
      calendarStartDays: link.calendarStartDays,
    });
    const variants = product.variants?.nodes || [];
    await prisma.productRentalConfig.upsert({
      where: { shopId_productId: { shopId, productId: product.id } },
      create: {
        shopId,
        productId: product.id,
        ...snapshot(product, variants),
        ...persistedSettings(settings),
        active: true,
      },
      update: {
        ...snapshot(product, variants),
        ...persistedSettings(settings),
        active: true,
      },
    });
    await syncProductUnits({
      shopId,
      productId: product.id,
      productTitle: product.title,
      variants,
    });
    saved.push({ productId: product.id, settings });
    counts.total += 1;
    if (current?.active) counts.updated += 1;
    else counts.linked += 1;
    if (link.readyToShip) counts.readyToShip += 1;
    else if (link.madeToOrder) counts.madeToOrder += 1;
    else counts.rentOnly += 1;
    if (link.both) counts.both += 1;
  }

  await writeMetafieldsForRows(admin, saved);
  return counts;
}

export async function unlinkProducts({ admin, shopId, productIds }) {
  const ids = uniqueProductIds(productIds);
  if (!ids.length) return [];
  await prisma.productRentalConfig.updateMany({
    where: { shopId, productId: { in: ids } },
    data: { active: false },
  });
  for (const id of ids) {
    await deactivateProductUnits(shopId, id);
  }
  await deleteMetafields(admin, ids);
  return ids;
}

export async function deactivateUnlinkedUnits(shopId) {
  const linked = await prisma.productRentalConfig.findMany({
    where: { shopId, active: true },
    select: { productId: true },
  });
  const ids = linked.map((row) => row.productId);
  if (!ids.length) {
    await prisma.rentalUnit.updateMany({
      where: { shopId, active: true },
      data: { active: false },
    });
    return;
  }
  await prisma.rentalUnit.updateMany({
    where: { shopId, active: true, productId: { notIn: ids } },
    data: { active: false },
  });
}

export function durationLabelsFromVariants(variants) {
  const labels = [];
  const seen = new Set();
  for (const variant of variants || []) {
    for (const option of variant.selectedOptions || []) {
      const named = RENT_FOR_NAME.test(option.name || "");
      const day = DAY_VALUE.exec(option.value || "");
      if (!named && !day) continue;
      const numeric = day || (named ? /^(\d+)$/.exec(String(option.value || "").trim()) : null);
      if (!numeric || seen.has(numeric[1])) continue;
      seen.add(numeric[1]);
      labels.push(numeric[1]);
    }
  }
  return labels.sort((a, b) => Number(a) - Number(b));
}

export function stockFromVariants(variants) {
  const nodes = variants || [];
  if (!nodes.length) return 1;
  return nodes.some((variant) => quantityFromVariantNode(variant) > 0) ? 1 : 0;
}

function snapshot(product, variants) {
  return {
    productTitle: product.title || null,
    productHandle: product.handle || null,
    productImage: product.featuredImage?.url || null,
    durationLabels: durationLabelsFromVariants(variants),
    stock: stockFromVariants(variants),
  };
}

function persistedSettings(settings) {
  return {
    bookingType: settings.bookingType,
    blockDates: settings.blockDates,
    calendarStartDays: settings.calendarStartDays,
    calendarEndDays: settings.calendarEndDays,
    weekdays: settings.weekdays,
    depositAmount: settings.depositAmount,
    depositPercent: settings.depositPercent,
  };
}

const PRODUCT_NODE_FIELDS = `
  id
  title
  handle
  tags
  featuredImage { url }
  variants(first: 100) {
    nodes {
      id
      title
      selectedOptions { name value }
      rentableQuantity: metafield(key: "rentable_quantity") { jsonValue }
    }
  }
`;

async function fetchProducts(admin, ids) {
  const data = await adminGraphql(admin, PRODUCTS_BY_ID, { ids });
  return (data?.nodes || []).filter((node) => node?.id);
}

async function fetchProductsByHandles(admin, handles) {
  const products = [];
  for (let i = 0; i < handles.length; i += HANDLE_BATCH) {
    const batch = handles.slice(i, i + HANDLE_BATCH);
    const varDefs = batch.map((_, index) => `$h${index}: ProductIdentifierInput!`).join(", ");
    const fields = batch
      .map((_, index) => `p${index}: productByIdentifier(identifier: $h${index}) { ${PRODUCT_NODE_FIELDS} }`)
      .join("\n");
    const query = `#graphql
      query ProductsByHandles(${varDefs}) {
        ${fields}
      }
    `;
    const variables = {};
    batch.forEach((handle, index) => {
      variables[`h${index}`] = { handle };
    });
    const data = await adminGraphql(admin, query, variables);
    for (let index = 0; index < batch.length; index += 1) {
      const product = data?.[`p${index}`];
      if (product?.id) products.push(product);
    }
  }
  return products;
}

async function fetchRentTaggedProducts(admin) {
  const products = [];
  const seenCursors = new Set();
  let cursor = null;

  for (let page = 0; page < 200; page += 1) {
    const data = await adminGraphql(admin, RENT_TAGGED_PRODUCTS, { cursor });
    const connection = data?.products;
    for (const node of connection?.nodes || []) {
      if (node?.id) products.push(node);
    }
    const next = connection?.pageInfo?.hasNextPage ? connection.pageInfo.endCursor : null;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }

  return products;
}

async function configsByProductId(shopId, productIds) {
  const byId = new Map();
  for (let i = 0; i < productIds.length; i += 100) {
    const rows = await prisma.productRentalConfig.findMany({
      where: { shopId, productId: { in: productIds.slice(i, i + 100) } },
    });
    for (const row of rows) byId.set(row.productId, row);
  }
  return byId;
}

async function writeMetafieldsForRows(admin, rows) {
  for (let i = 0; i < rows.length; i += METAFIELD_BATCH) {
    const metafields = rows.slice(i, i + METAFIELD_BATCH).map((row) => ({
      ownerId: row.productId,
      key: "rental_settings",
      type: "json",
      value: JSON.stringify(metafieldPayload(row.settings)),
    }));
    const data = await adminGraphql(admin, SET_METAFIELDS, { metafields });
    const errors = data?.metafieldsSet?.userErrors || [];
    if (errors.length) {
      const failure = new Error(errors.map((error) => error.message).join("; "));
      failure.rejected = true;
      throw failure;
    }
  }
}

const syncingShops = new Set();

// Pushes saved settings to the storefront for rows a migration changed. Safe to
// call on every page load: it stops when nothing is pending and resumes after a restart.
export async function syncPendingMetafields(admin, shopId) {
  if (syncingShops.has(shopId)) return { synced: 0, failed: 0 };
  syncingShops.add(shopId);
  let synced = 0;
  const failed = [];
  try {
    for (;;) {
      const rows = await prisma.productRentalConfig.findMany({
        where: { shopId, active: true, metafieldPending: true, id: { notIn: failed } },
        orderBy: { id: "asc" },
        take: METAFIELD_BATCH,
      });
      if (!rows.length) break;
      let written = rows;
      try {
        await writeWithRetry(admin, rows.map(metafieldRow));
      } catch (error) {
        // Shopify is still unreachable after the retries. The next app visit continues from here.
        if (!error.rejected) throw error;
        // One bad product rejects the whole batch, so retry them one at a time.
        console.warn("[metafield sync] batch failed, retrying one by one", error);
        written = [];
        for (const row of rows) {
          try {
            await writeWithRetry(admin, [metafieldRow(row)]);
            written.push(row);
          } catch (rowError) {
            if (!rowError.rejected) throw rowError;
            failed.push(row.id);
            console.error(`[metafield sync] ${row.productId} failed`, rowError);
          }
        }
        if (!written.length) continue;
      }
      // Match updatedAt so a save made during the write stays pending, and keep it unchanged for sorting.
      const cleared = await prisma.$transaction(
        written.map((row) =>
          prisma.productRentalConfig.updateMany({
            where: { id: row.id, updatedAt: row.updatedAt },
            data: { metafieldPending: false, updatedAt: row.updatedAt },
          }),
        ),
      );
      synced += cleared.reduce((total, result) => total + result.count, 0);
    }
  } finally {
    syncingShops.delete(shopId);
  }
  if (synced || failed.length) {
    console.log(`[metafield sync] updated ${synced} product(s), ${failed.length} failed`);
  }
  return { synced, failed: failed.length };
}

// Rate limits and network errors pass, so wait and try again. A rejected value will not.
async function writeWithRetry(admin, rows) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await writeMetafieldsForRows(admin, rows);
    } catch (error) {
      if (error.rejected || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

function metafieldRow(row) {
  return { productId: row.productId, settings: row };
}

async function writeMetafields(admin, productIds, settings) {
  const value = JSON.stringify(metafieldPayload(settings));
  for (let i = 0; i < productIds.length; i += METAFIELD_BATCH) {
    const metafields = productIds.slice(i, i + METAFIELD_BATCH).map((ownerId) => ({
      ownerId,
      key: "rental_settings",
      type: "json",
      value,
    }));
    const data = await adminGraphql(admin, SET_METAFIELDS, { metafields });
    const errors = data?.metafieldsSet?.userErrors || [];
    if (errors.length) throw new Error(errors.map((error) => error.message).join("; "));
  }
}

async function deleteMetafields(admin, productIds) {
  for (let i = 0; i < productIds.length; i += METAFIELD_BATCH) {
    const metafields = productIds.slice(i, i + METAFIELD_BATCH).map((ownerId) => ({
      ownerId,
      namespace: "$app",
      key: "rental_settings",
    }));
    const data = await adminGraphql(admin, DELETE_METAFIELDS, { metafields });
    const errors = data?.metafieldsDelete?.userErrors || [];
    const missing = errors.filter((error) => /not exist|not found/i.test(error.message || ""));
    if (errors.length && missing.length !== errors.length) {
      throw new Error(errors.map((error) => error.message).join("; "));
    }
  }
}

function uniqueProductIds(productIds) {
  const ids = [];
  const seen = new Set();
  for (const id of productIds || []) {
    const gid = toProductGid(id);
    if (!gid || seen.has(gid)) continue;
    seen.add(gid);
    ids.push(gid);
  }
  return ids;
}

async function adminGraphql(admin, query, variables) {
  const res = await admin.graphql(query, { variables });
  const body = await res.json();
  if (body.errors?.length) {
    throw new Error(body.errors.map((error) => error.message).join("; "));
  }
  return body.data;
}
