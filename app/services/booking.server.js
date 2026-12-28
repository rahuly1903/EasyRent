import prisma from "../db.server";
import { addDaysUtc, diffDaysUtc, parseYmd, todayUtc, toUtcMidnight } from "../lib/dates";
import { productRentableQuantity } from "../lib/rentable-quantity";
import { canBook, computeBlockWindow, resolveBuffers } from "./availability.server";
import { findUnit } from "./rental-unit.server";
import { getSettings } from "./shop.server";
import { toVariantGid } from "../lib/shopify-ids";
import { syncOneProduct } from "./sync.server";

export async function createBookingsFromOrder({
  shopId,
  order,
  topic = "ORDERS_CREATE",
  admin,
  shopDomain,
}) {
  const log = `[webhook ${topic}]`;
  if (!order?.orderId) {
    console.warn(`${log} no order id, cannot create bookings`);
    return { created: 0, skipped: 0, failed: 0 };
  }

  const items = order.lineItems || [];
  console.log(
    `${log} processing ${items.length} line item(s) for ${order.orderId} ${order.orderName || ""}`.trim(),
  );

  let created = 0;
  let skipped = 0;
  let failed = 0;
  const syncedProducts = new Set();
  const syncFailed = new Set();

  for (const li of items) {
    try {
      const props = parseLineItemProps(li.properties);
      const opts = parseVariantOptions([
        ...(li.selectedOptions || []),
        ...(Array.isArray(li.properties) ? li.properties : []),
      ]);
      if (isDepositLine(li, props)) {
        console.warn(`${log} skip line ${li.id}: security deposit`);
        skipped += 1;
        continue;
      }
      if (!props.rentalStart) {
        console.warn(`${log} skip line ${li.id}: no Rental Start`, summarizeProperties(li.properties));
        skipped += 1;
        continue;
      }
      if (!li.productId) {
        console.warn(`${log} skip line ${li.id}: no product id`);
        skipped += 1;
        continue;
      }
      if (!li.variantId) {
        console.warn(`${log} skip line ${li.id}: no variant id`);
        skipped += 1;
        continue;
      }

      if (admin && shopDomain && !syncedProducts.has(li.productId)) {
        syncedProducts.add(li.productId);
        try {
          const sync = await syncOneProduct({
            admin,
            shopDomain,
            productId: li.productId,
          });
          if (sync?.skipped && sync.reason === "not-rental") {
            console.warn(`${log} skip line ${li.id}: product is not a rental`);
            skipped += 1;
            continue;
          }
        } catch (e) {
          syncFailed.add(li.productId);
          console.warn(`${log} product sync failed for ${li.productId}, using cached unit`, e);
        }
      }

      const dates = parseRentalDates(props.rentalDates);
      const lineItemId = li.id ? String(li.id) : null;
      const bookingInput = {
        shopId,
        productId: li.productId,
        variantId: li.variantId,
        orderId: order.orderId,
        orderName: order.orderName,
        lineItemId,
        customerId: order.customerId,
        customerEmail: order.customerEmail,
        status: order.bookingStatus,
      };
      // An unknown product after a failed sync may still be a rental, so let Shopify retry.
      const checkUnit = (result) => {
        if (result.reason === "not-rental" && syncFailed.has(li.productId)) {
          throw new Error(`Product ${li.productId} could not be synced`);
        }
      };

      if (dates.length) {
        for (const date of dates) {
          const result = await createBookingFromLineItem({
            ...bookingInput,
            duration: 1,
            startDate: date,
          });
          checkUnit(result);
          if (result.skipped) {
            console.warn(`${log} skip line ${li.id}: ${result.reason || "not a rental"}`);
            skipped += 1;
          } else if (result.created) {
            console.log(`${log} created booking ${result.booking.id} line ${li.id} date=${date}`);
            created += 1;
          } else {
            skipped += 1;
          }
        }
        continue;
      }

      const duration = durationFromProps(props, opts, li);

      const result = await createBookingFromLineItem({
        ...bookingInput,
        duration,
        startDate: props.rentalStart,
      });
      checkUnit(result);

      if (result.skipped) {
        console.warn(`${log} skip line ${li.id}: ${result.reason || "not a rental"}`);
        skipped += 1;
      } else if (result.created) {
        console.log(
          `${log} created booking ${result.booking.id} line ${li.id} variant=${li.variantId} start=${props.rentalStart} days=${duration}`,
        );
        created += 1;
      } else {
        console.log(`${log} booking already exists ${result.booking.id} for line ${li.id}`);
        skipped += 1;
      }
    } catch (e) {
      failed += 1;
      console.error(`${log} booking create failed for line ${li?.id}`, e);
    }
  }

  console.log(`${log} done ${order.orderId} created=${created} skipped=${skipped} failed=${failed}`);
  return { created, skipped, failed };
}

export async function createBookingFromLineItem({
  shopId,
  productId,
  duration,
  startDate,
  variantId,
  orderId,
  orderName,
  lineItemId,
  customerId,
  customerEmail,
  status = "pending",
}) {
  const start = toUtcMidnight(startDate);
  // Retrying cannot repair a bad date, so skip it instead of failing the webhook.
  if (!start) return { created: false, skipped: true, reason: "invalid Rental Start" };

  const variantGid = toVariantGid(variantId);
  if (!variantGid) throw new Error(`Missing variant id for product ${productId}`);

  const unit = await findUnit({ shopId, productId, variantId: variantGid });
  if (!unit || !unit.active) {
    return { created: false, skipped: true, reason: "not-rental" };
  }
  const settings = await getSettings(shopId);
  const days = Math.max(1, Number(duration) || 1);
  const end = addDaysUtc(start, days - 1);
  const { before, after } = resolveBuffers(unit, settings);
  const { blockStart, blockEnd } = computeBlockWindow({
    startDate: start,
    endDate: end,
    before,
    after,
  });

  const ok = await canBook({
    unitId: unit.id,
    blockStart,
    blockEnd,
    quantity: productRentableQuantity(unit.quantity),
  });
  // The customer has already ordered, so record the booking and let the merchant sort out the clash.
  if (!ok) {
    console.warn(`[booking] double booking: order ${orderName || orderId} unit ${unit.id} from ${start.toISOString()}`);
  }

  return prisma.$transaction(async (tx) => {
    if (orderId && lineItemId) {
      // Shopify can deliver the same webhook twice at once. Wait for the other copy, then look for its booking.
      const key = `${shopId}|${orderId}|${lineItemId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      const existing = await tx.booking.findFirst({
        where: { shopId, orderId, lineItemId, startDate: start },
      });
      if (existing) return { booking: existing, created: false };
    }
    const booking = await tx.booking.create({
      data: {
        shopId,
        rentalUnitId: unit.id,
        variantId: variantGid,
        orderId,
        orderName,
        lineItemId,
        customerId,
        customerEmail,
        startDate: start,
        endDate: end,
        blockStart,
        blockEnd,
        status,
      },
    });
    return { booking, created: true };
  });
}

// Current and future bookings whose blocked days overlap another booking of the same product.
// Returns a map of booking id to the order names it clashes with.
export async function findDoubleBookings(shopId) {
  const bookings = await prisma.booking.findMany({
    where: { shopId, status: { not: "cancelled" }, blockEnd: { gte: todayUtc() } },
    select: {
      id: true,
      orderName: true,
      blockStart: true,
      blockEnd: true,
      rentalUnit: { select: { productId: true } },
    },
    orderBy: { blockStart: "asc" },
  });
  const byProduct = new Map();
  for (const booking of bookings) {
    const list = byProduct.get(booking.rentalUnit.productId) || [];
    list.push(booking);
    byProduct.set(booking.rentalUnit.productId, list);
  }
  const clashes = new Map();
  const add = (booking, other) => {
    const names = clashes.get(booking.id) || [];
    names.push(other.orderName || "another booking");
    clashes.set(booking.id, names);
  };
  for (const list of byProduct.values()) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length && list[j].blockStart <= list[i].blockEnd; j += 1) {
        add(list[i], list[j]);
        add(list[j], list[i]);
      }
    }
  }
  return clashes;
}

export async function setStatusByOrder(shopId, orderId, status) {
  return prisma.booking.updateMany({
    where: { shopId, orderId: { in: orderIdVariants(orderId) } },
    data: { status },
  });
}

export async function cancelByOrder(shopId, orderId) {
  return setStatusByOrder(shopId, orderId, "cancelled");
}

export async function markPaid(shopId, orderId) {
  return prisma.booking.updateMany({
    where: { shopId, orderId: { in: orderIdVariants(orderId) }, status: "pending" },
    data: { status: "confirmed" },
  });
}

export async function overrideBufferForBooking({ bookingId, before, after }) {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { rentalUnit: true },
  });
  if (!b) return null;
  const settings = await getSettings(b.shopId);
  const buffers = resolveBuffers(
    {
      bufferDaysBefore: before ?? b.rentalUnit.bufferDaysBefore,
      bufferDaysAfter: after ?? b.rentalUnit.bufferDaysAfter,
    },
    settings,
  );
  const bfBefore = buffers.before;
  const bfAfter = buffers.after;
  const win = computeBlockWindow({
    startDate: b.startDate,
    endDate: b.endDate,
    before: bfBefore,
    after: bfAfter,
  });
  return prisma.booking.update({
    where: { id: bookingId },
    data: { blockStart: win.blockStart, blockEnd: win.blockEnd },
  });
}

export async function setBookingStatus(bookingId, status) {
  return prisma.booking.update({ where: { id: bookingId }, data: { status } });
}

export function bookingListWhere(shopId, tab) {
  const today = todayUtc();
  const tomorrow = addDaysUtc(today, 1);
  const in14 = addDaysUtc(today, 14);
  switch (tab) {
    case "deliveries":
      return {
        shopId,
        status: { in: ["pending", "confirmed"] },
        startDate: { gte: today, lt: tomorrow },
      };
    case "pickups":
      return {
        shopId,
        status: { in: ["confirmed", "out"] },
        endDate: { gte: today, lt: tomorrow },
      };
    case "overdue":
      return {
        shopId,
        status: { in: ["confirmed", "out"] },
        endDate: { lt: today },
      };
    case "upcoming":
      return {
        shopId,
        status: { in: ["pending", "confirmed"] },
        startDate: { gte: tomorrow, lt: in14 },
      };
    case "all":
    default:
      return { shopId };
  }
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_DAY = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})\b(?:,?\s+(20\d{2})\b)?/i;
const ISO_DATE = /\b(\d{4}-\d{2}-\d{2})\b/;

// Every word must match at least one field, so "1042 lehenga" narrows the list.
export function bookingSearchWhere(query, today = todayUtc()) {
  let text = String(query || "").trim();
  const and = [];

  const iso = ISO_DATE.exec(text);
  const isoDate = parseYmd(iso?.[1]);
  const named = isoDate ? null : MONTH_DAY.exec(text);
  if (isoDate) {
    and.push(onDates([isoDate]));
    text = text.replace(iso[0], " ");
  } else if (named) {
    const month = MONTHS.indexOf(named[1].slice(0, 3).toLowerCase());
    const thisYear = today.getUTCFullYear();
    const years = named[3] ? [Number(named[3])] : [thisYear - 1, thisYear, thisYear + 1];
    and.push(onDates(years.map((year) => new Date(Date.UTC(year, month, Number(named[2]))))));
    text = text.replace(named[0], " ");
  }

  for (const word of text.split(/\s+/)) {
    const term = word.replace(/^#/, "");
    if (!term) continue;
    const contains = { contains: term.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" };
    const or = [
      { orderName: contains },
      { customerEmail: contains },
      { status: contains },
      { rentalUnit: { productTitle: contains } },
      { rentalUnit: { variantTitle: contains } },
    ];
    // Shopify order ids are long. A short number is an order number, not part of an id.
    if (/^\d{8,}$/.test(term)) or.push({ orderId: { endsWith: term } });
    and.push({ OR: or });
  }
  return and.length ? { AND: and } : {};
}

function onDates(dates) {
  return { OR: [{ startDate: { in: dates } }, { endDate: { in: dates } }] };
}

export async function listBookingsPage({ shopId, tab, q = "", page = 1, pageSize = 10 }) {
  const clashes = await findDoubleBookings(shopId);
  const where = {
    ...bookingListWhere(shopId, tab),
    ...(tab === "double" ? { id: { in: [...clashes.keys()] } } : {}),
    ...bookingSearchWhere(q),
  };
  const safePage = Math.max(1, Number(page) || 1);
  const take = Math.max(1, Number(pageSize) || 10);
  const orderBy = [{ createdAt: "desc" }, { id: "desc" }];
  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: { rentalUnit: true },
      orderBy,
      take,
      skip: (safePage - 1) * take,
    }),
    prisma.booking.count({ where }),
  ]);
  return {
    bookings: bookings.map((booking) => ({ ...booking, clashes: clashes.get(booking.id) || [] })),
    doubleCount: clashes.size,
    total,
    page: safePage,
    pageSize: take,
    totalPages: Math.max(1, Math.ceil(total / take)),
  };
}

export async function dashboardBuckets(shopId) {
  const [deliveries, pickups, overdue, upcoming] = await Promise.all([
    prisma.booking.findMany({
      where: bookingListWhere(shopId, "deliveries"),
      include: { rentalUnit: true },
      orderBy: { startDate: "asc" },
    }),
    prisma.booking.findMany({
      where: bookingListWhere(shopId, "pickups"),
      include: { rentalUnit: true },
      orderBy: { endDate: "asc" },
    }),
    prisma.booking.findMany({
      where: bookingListWhere(shopId, "overdue"),
      include: { rentalUnit: true },
      orderBy: { endDate: "asc" },
    }),
    prisma.booking.findMany({
      where: bookingListWhere(shopId, "upcoming"),
      include: { rentalUnit: true },
      orderBy: { startDate: "asc" },
    }),
  ]);
  return { deliveries, pickups, overdue, upcoming };
}

export function parseLineItemProps(properties) {
  const map = attributesToMap(properties);
  return {
    rentalStart: map["rental start"] || map["rentalstart"] || map["rental_start"] || null,
    rentalEnd: map["rental end"] || map["rentalend"] || map["rental_end"] || null,
    rentalDates: map["rental dates"] || map["rentaldates"] || map["rental_dates"] || null,
    duration: map["duration"] || map["rent for"] || map["rentfor"] || null,
    deposit: map["deposit"] || null,
  };
}

function isDepositLine(lineItem, props) {
  if (String(props?.deposit || "").toLowerCase() === "true") return true;
  const title = `${lineItem?.title || ""} ${lineItem?.variantTitle || ""}`.toLowerCase();
  return title.includes("security deposit");
}

export function parseVariantOptions(variantOptions) {
  const map = attributesToMap(variantOptions);
  return {
    duration: map["duration"] || map["rent for"] || map["rentfor"] || null,
  };
}

export function parseDurationFromTitle(title) {
  if (!title) return null;
  const match = /(\d+)\s*-?\s*day/i.exec(title);
  return match ? Number(match[1]) : null;
}

function durationFromProps(props, opts, lineItem) {
  const start = toUtcMidnight(props.rentalStart);
  const end = toUtcMidnight(props.rentalEnd);
  if (start && end) {
    const inclusive = diffDaysUtc(end, start) + 1;
    if (inclusive > 0) return inclusive;
  }
  return (
    parseDurationValue(props.duration) ||
    parseDurationValue(opts.duration) ||
    parseDurationFromTitle(lineItem.variantTitle) ||
    1
  );
}

function parseRentalDates(value) {
  if (!value) return [];
  const seen = new Set();
  const dates = [];
  for (const part of String(value).split(/[,\s]+/)) {
    const match = /^(\d{4}-\d{2}-\d{2})$/.exec(part.trim());
    if (!match || seen.has(match[1])) continue;
    seen.add(match[1]);
    dates.push(match[1]);
  }
  return dates;
}

function parseDurationValue(value) {
  if (value == null || value === "") return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const match = /(\d+)/.exec(String(value));
  return match ? Number(match[1]) : null;
}

function attributesToMap(properties) {
  const map = {};
  if (!properties) return map;
  if (Array.isArray(properties)) {
    for (const item of properties) {
      if (!item) continue;
      const name = normalizeAttrName(item.name || item.key);
      if (name) map[name] = item.value;
    }
    return map;
  }
  if (typeof properties === "object") {
    for (const [key, value] of Object.entries(properties)) {
      const name = normalizeAttrName(key);
      if (name) map[name] = value;
    }
  }
  return map;
}

function normalizeAttrName(name) {
  return (name || "")
    .toString()
    .toLowerCase()
    .replace(/^_/, "")
    .trim();
}

function summarizeProperties(properties) {
  if (!properties) return [];
  if (Array.isArray(properties)) {
    return properties.map((item) => item?.name || item?.key).filter(Boolean);
  }
  if (typeof properties === "object") return Object.keys(properties);
  return [];
}

function orderIdVariants(orderId) {
  if (!orderId) return [];
  const ids = [String(orderId)];
  const match = /gid:\/\/shopify\/Order\/(\d+)/.exec(String(orderId));
  if (match) ids.push(match[1]);
  return [...new Set(ids)];
}
