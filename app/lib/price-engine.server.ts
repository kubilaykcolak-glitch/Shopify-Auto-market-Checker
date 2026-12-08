/**
 * Price Engine
 *
 * The core sync loop. For each tracked product it:
 * 1. Fetches current market price from the configured price source
 * 2. Evaluates all enabled automation rules in priority order
 * 3. Executes the first matching action (update price, disable, floor, notify)
 * 4. Logs every check and action to PriceLog
 * 5. Sends Slack / email alerts when rules trigger
 *
 * Rule evaluation order (most protective first):
 *   price_floor → price_drop → price_rise → notify
 *
 * Shopify API calls use GraphQL mutations via the Shopify App Remix SDK
 * (productVariantsBulkUpdate, inventorySetQuantities / inventoryActivate)
 * rather than raw REST calls.
 */

import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";
import { getTCGPlayerPrice } from "./tcgplayer.server";
import { getEbayMarketPrice } from "./ebay.server";
import { getPriceChartingPrice } from "./pricecharting.server";
import { sendPriceAlert } from "./resend.server";
import type { AutomationRule, TrackedProduct, StoreSettings } from "@prisma/client";

// ── Types ────────────────────────────────────────────────────────────────────

/** The graphql method from the Shopify admin API client. */
type AdminGraphql = (
  query: string,
  options?: { variables?: Record<string, unknown> }
) => Promise<Response>;

// ── GID helpers ──────────────────────────────────────────────────────────────

function toProductGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/Product/${id}`;
}

function toVariantGid(id: string): string {
  return id.startsWith("gid://") ? id : `gid://shopify/ProductVariant/${id}`;
}

// ── Price fetching ───────────────────────────────────────────────────────────

export async function fetchMarketPrice(product: TrackedProduct): Promise<number | null> {
  try {
    switch (product.priceSource) {
      case "tcgplayer":
        return await getTCGPlayerPrice(product.externalId, product.cardCondition);

      case "ebay": {
        const query = product.ebaySearchQuery ?? product.externalName;
        const categoryId = product.ebayCategoryId ?? (product.isSealed ? "183455" : "183454");
        return await getEbayMarketPrice(query, categoryId, 30);
      }

      case "pricecharting":
        return await getPriceChartingPrice(product.externalId, product.cardCondition);

      default:
        throw new Error(`Unknown price source: ${product.priceSource}`);
    }
  } catch (error) {
    console.error(`[PriceEngine] Failed to fetch price for product ${product.id} (${product.shopifyProductTitle}):`, error);
    return null;
  }
}

// ── Shopify GraphQL API calls ────────────────────────────────────────────────

async function updateShopifyPrice(
  graphql: AdminGraphql,
  productId: string,
  variantId: string,
  newPrice: number
): Promise<boolean> {
  const productGid = toProductGid(productId);
  const variantGid = toVariantGid(variantId);

  try {
    const response = await graphql(
      `mutation UpdateVariantPrice($productId: ID!, $variantId: ID!, $price: Money!) {
        productVariantsBulkUpdate(
          productId: $productId
          variants: [{ id: $variantId, price: $price }]
        ) {
          productVariants { id price }
          userErrors { field message }
        }
      }`,
      { variables: { productId: productGid, variantId: variantGid, price: newPrice.toFixed(2) } }
    );

    const { data, errors } = await response.json() as {
      data?: { productVariantsBulkUpdate?: { userErrors: { field: string; message: string }[] } };
      errors?: { message: string }[];
    };

    if (errors?.length) {
      console.error(`[PriceEngine] updateShopifyPrice GraphQL error: ${errors[0].message}`);
      return false;
    }

    const userErrors = data?.productVariantsBulkUpdate?.userErrors ?? [];
    if (userErrors.length) {
      console.error(`[PriceEngine] updateShopifyPrice userError: ${userErrors[0].message}`);
      return false;
    }

    return true;
  } catch (error) {
    console.error("[PriceEngine] updateShopifyPrice network error:", error);
    return false;
  }
}

type InventoryResult = { ok: true } | { ok: false; error: string };

async function setShopifyInventory(
  graphql: AdminGraphql,
  variantId: string,
  quantity: number
): Promise<InventoryResult> {
  const variantGid = toVariantGid(variantId);

  try {
    // Step 1: Get inventoryItem ID, tracking status, and existing location
    const variantResp = await graphql(
      `query GetVariantInventory($id: ID!) {
        productVariant(id: $id) {
          inventoryItem {
            id
            tracked
            inventoryLevels(first: 1) {
              nodes {
                location { id }
              }
            }
          }
        }
      }`,
      { variables: { id: variantGid } }
    );

    const { data: variantData, errors: variantErrors } = await variantResp.json() as {
      data?: {
        productVariant?: {
          inventoryItem?: {
            id: string;
            tracked: boolean;
            inventoryLevels: { nodes: { location: { id: string } }[] };
          };
        };
      };
      errors?: { message: string }[];
    };

    if (variantErrors?.length) {
      return { ok: false, error: `GraphQL error: ${variantErrors[0].message}` };
    }

    const inventoryItem = variantData?.productVariant?.inventoryItem;
    if (!inventoryItem) {
      return { ok: false, error: `Variant ${variantGid} not found or has no inventory item. Gift cards and certain digital products do not support inventory management.` };
    }

    if (!inventoryItem.tracked) {
      return { ok: false, error: `Inventory tracking is not enabled for this variant. Enable "Track quantity" in Shopify admin → Products → [product] → Inventory.` };
    }

    const inventoryItemId = inventoryItem.id;
    const existingLocationId = inventoryItem.inventoryLevels?.nodes?.[0]?.location?.id;

    // Step 2a: Existing location → set quantity with inventorySetQuantities
    if (existingLocationId) {
      const setResp = await graphql(
        `mutation SetInventoryQuantity($inventoryItemId: ID!, $locationId: ID!, $quantity: Int!) {
          inventorySetQuantities(input: {
            name: "available"
            reason: "correction"
            ignoreCompareQuantity: true
            quantities: [{ inventoryItemId: $inventoryItemId, locationId: $locationId, quantity: $quantity }]
          }) {
            userErrors { message }
          }
        }`,
        { variables: { inventoryItemId, locationId: existingLocationId, quantity } }
      );

      const { data: setData, errors: setErrors } = await setResp.json() as {
        data?: { inventorySetQuantities?: { userErrors: { message: string }[] } };
        errors?: { message: string }[];
      };

      if (setErrors?.length) {
        return { ok: false, error: `GraphQL error setting inventory: ${setErrors[0].message}` };
      }

      const userErrors = setData?.inventorySetQuantities?.userErrors ?? [];
      if (userErrors.length) {
        return { ok: false, error: `Shopify rejected the inventory update: ${userErrors[0].message}` };
      }

      console.log(`[PriceEngine] ✓ Inventory set to ${quantity} for variant ${variantGid} at location ${existingLocationId}`);
      return { ok: true };
    }

    // Step 2b: No existing level → find first location and activate inventory there
    const locResp = await graphql(`{ locations(first: 1) { nodes { id } } }`);
    const { data: locData, errors: locErrors } = await locResp.json() as {
      data?: { locations?: { nodes: { id: string }[] } };
      errors?: { message: string }[];
    };

    if (locErrors?.length) {
      return { ok: false, error: `Could not fetch store locations: ${locErrors[0].message}` };
    }

    const locationId = locData?.locations?.nodes?.[0]?.id;
    if (!locationId) {
      return { ok: false, error: "No locations found for this store — inventory cannot be managed." };
    }

    const activateResp = await graphql(
      `mutation ActivateInventory($inventoryItemId: ID!, $locationId: ID!, $available: Int!) {
        inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) {
          userErrors { message }
        }
      }`,
      { variables: { inventoryItemId, locationId, available: quantity } }
    );

    const { data: activateData, errors: activateErrors } = await activateResp.json() as {
      data?: { inventoryActivate?: { userErrors: { message: string }[] } };
      errors?: { message: string }[];
    };

    if (activateErrors?.length) {
      return { ok: false, error: `GraphQL error activating inventory: ${activateErrors[0].message}` };
    }

    const activateUserErrors = activateData?.inventoryActivate?.userErrors ?? [];
    if (activateUserErrors.length) {
      return { ok: false, error: `Could not activate inventory at location: ${activateUserErrors[0].message}` };
    }

    console.log(`[PriceEngine] ✓ Inventory activated to ${quantity} for variant ${variantGid} at location ${locationId}`);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: `Network error while updating Shopify inventory: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ── Alert helper ─────────────────────────────────────────────────────────────

type AlertSettings = Pick<StoreSettings, "emailAlerts" | "alertEmail" | "slackWebhookUrl" | "discordWebhookUrl">;

async function sendAlerts(
  settings: AlertSettings,
  productTitle: string,
  actionTaken: string,
  actionDetail: string,
  newPrice: number,
  previousPrice: number,
  changePercent: number
): Promise<void> {
  if (settings.slackWebhookUrl) {
    const sign = changePercent >= 0 ? "+" : "";
    try {
      await fetch(settings.slackWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: [
            `🃏 *PriceSync Alert*`,
            `*Product:* ${productTitle}`,
            `*Action:* ${actionTaken.replace(/_/g, " ")}`,
            `*Detail:* ${actionDetail}`,
            `Prev: £${previousPrice.toFixed(2)} → New: £${newPrice.toFixed(2)} (${sign}${changePercent.toFixed(1)}%)`,
          ].join("\n"),
        }),
      });
    } catch (e) {
      console.error("[PriceEngine] Slack alert failed:", e);
    }
  }

  if (settings.discordWebhookUrl) {
    const sign = changePercent >= 0 ? "+" : "";
    try {
      await fetch(settings.discordWebhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: [
            `🃏 **PriceSync Alert**`,
            `**Product:** ${productTitle}`,
            `**Action:** ${actionTaken.replace(/_/g, " ")}`,
            `**Detail:** ${actionDetail}`,
            `Prev: £${previousPrice.toFixed(2)} → New: £${newPrice.toFixed(2)} (${sign}${changePercent.toFixed(1)}%)`,
          ].join("\n"),
        }),
      });
    } catch (e) {
      console.error("[PriceEngine] Discord alert failed:", e);
    }
  }

  if (settings.emailAlerts && settings.alertEmail) {
    await sendPriceAlert({
      to: settings.alertEmail,
      productTitle,
      actionTaken,
      actionDetail,
      previousPrice,
      newPrice,
      changePercent,
    });
  }
}

// ── Rule evaluation ──────────────────────────────────────────────────────────

interface RuleResult {
  actionTaken: string;
  actionDetail: string;
  appliedShopifyPrice?: number;
}

async function evaluateRules(
  product: TrackedProduct,
  newPrice: number,
  previousPrice: number,
  rules: AutomationRule[],
  graphql: AdminGraphql,
  settings: AlertSettings
): Promise<RuleResult> {
  if (previousPrice <= 0) {
    return { actionTaken: "nothing", actionDetail: "No baseline price — skipping rule evaluation" };
  }

  const changePercent = ((newPrice - previousPrice) / previousPrice) * 100;
  const enabledRules = rules.filter((r) => r.isEnabled);

  console.log(
    `[PriceEngine] evaluateRules: "${product.shopifyProductTitle}" | change ${changePercent.toFixed(2)}% | ${enabledRules.length} enabled rule(s): [${enabledRules.map((r) => `${r.ruleType}/${r.action}`).join(", ")}]`
  );

  if (enabledRules.length === 0) {
    return {
      actionTaken: "nothing",
      actionDetail: `Market price is £${newPrice.toFixed(2)} (${changePercent >= 0 ? "+" : ""}${changePercent.toFixed(1)}% vs your store price of £${previousPrice.toFixed(2)}). No automation rules are configured, so no action was taken.`,
    };
  }

  const ruleOrder = ["price_floor", "price_drop", "price_rise", "notify"];
  const sorted = [...enabledRules].sort(
    (a, b) => ruleOrder.indexOf(a.ruleType) - ruleOrder.indexOf(b.ruleType)
  );

  let actionTaken = "nothing";
  let actionDetail = `Market price is £${newPrice.toFixed(2)} (${changePercent >= 0 ? "+" : ""}${changePercent.toFixed(1)}% vs store price £${previousPrice.toFixed(2)}). Rules were checked but none matched the current conditions.`;
  let appliedShopifyPrice: number | undefined;

  for (const rule of sorted) {
    // ── Floor check ──────────────────────────────────────────────────────────
    if (rule.ruleType === "price_floor") {
      if (!product.costPrice) {
        console.warn(`[PriceEngine] Floor rule "${rule.name}" skipped for product ${product.id}: costPrice not set`);
        continue;
      }
      const marginPct = rule.actionValue ?? 10;
      const floorPrice = product.costPrice * (1 + marginPct / 100);

      if (newPrice < floorPrice) {
        if (rule.action === "disable_product") {
          const invResult = await setShopifyInventory(graphql, product.shopifyVariantId, 0);
          if (invResult.ok) {
            await prisma.trackedProduct.update({
              where: { id: product.id },
              data: { disabledByRule: true },
            });
            const detail = `Product set to out of stock by rule "${rule.name}". Market price £${newPrice.toFixed(2)} fell below the floor of £${floorPrice.toFixed(2)}, calculated from your cost price (£${product.costPrice.toFixed(2)}) plus ${marginPct}% minimum margin. Shopify inventory set to 0.`;
            await sendAlerts(settings, product.shopifyProductTitle, "product_disabled", detail, newPrice, previousPrice, changePercent);
            return { actionTaken: "product_disabled", actionDetail: detail };
          } else {
            console.error(`[PriceEngine] Floor rule "${rule.name}" matched but setShopifyInventory failed: ${invResult.error}`);
            actionDetail = `Rule "${rule.name}" triggered (floor breach): ${invResult.error}`;
          }
        } else {
          const applied = await updateShopifyPrice(graphql, product.shopifyProductId, product.shopifyVariantId, floorPrice);
          if (applied) {
            const detail = `Floor price protection triggered by rule "${rule.name}". Market price £${newPrice.toFixed(2)} fell below the minimum of £${floorPrice.toFixed(2)} (cost £${product.costPrice.toFixed(2)} + ${marginPct}% margin). Shopify price set to £${floorPrice.toFixed(2)} to protect your margin.`;
            await sendAlerts(settings, product.shopifyProductTitle, "floor_applied", detail, floorPrice, previousPrice, changePercent);
            actionTaken = "floor_applied";
            actionDetail = detail;
            appliedShopifyPrice = floorPrice;
          } else {
            console.error(`[PriceEngine] Floor rule "${rule.name}" matched but updateShopifyPrice failed`);
            actionDetail = `Rule "${rule.name}" triggered: market £${newPrice.toFixed(2)} is below floor £${floorPrice.toFixed(2)}, but the Shopify price update failed. Check your Shopify access token has write_products permission.`;
          }
        }
      }
      continue;
    }

    // ── Price drop ───────────────────────────────────────────────────────────
    if (rule.ruleType === "price_drop" && changePercent <= -(rule.thresholdPct ?? 0)) {
      console.log(`[PriceEngine] Price drop rule "${rule.name}" matched (${changePercent.toFixed(2)}% <= -${rule.thresholdPct}%) — action: ${rule.action}`);
      if (rule.action === "disable_product") {
        const invResult = await setShopifyInventory(graphql, product.shopifyVariantId, 0);
        if (invResult.ok) {
          await prisma.trackedProduct.update({
            where: { id: product.id },
            data: { disabledByRule: true },
          });
          const detail = `Product set to out of stock by rule "${rule.name}". Market price dropped ${Math.abs(changePercent).toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), which exceeded your ${rule.thresholdPct}% threshold. Shopify inventory set to 0.`;
          await sendAlerts(settings, product.shopifyProductTitle, "product_disabled", detail, newPrice, previousPrice, changePercent);
          return { actionTaken: "product_disabled", actionDetail: detail };
        } else {
          console.error(`[PriceEngine] Price drop rule "${rule.name}" matched but setShopifyInventory failed: ${invResult.error}`);
          actionTaken = "rule_failed";
          actionDetail = `Rule "${rule.name}" triggered: price dropped ${Math.abs(changePercent).toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), exceeding your ${rule.thresholdPct}% threshold — but the inventory update failed. Reason: ${invResult.error}`;
        }
      } else if (rule.action === "update_price") {
        const updated = await updateShopifyPrice(graphql, product.shopifyProductId, product.shopifyVariantId, newPrice);
        if (updated) {
          actionTaken = "price_updated";
          actionDetail = `Shopify price lowered to £${newPrice.toFixed(2)} to match the market. Price dropped ${Math.abs(changePercent).toFixed(1)}% from £${previousPrice.toFixed(2)}, triggered by rule "${rule.name}" (threshold: ${rule.thresholdPct}%).`;
        } else {
          console.error(`[PriceEngine] Price drop rule "${rule.name}" matched but updateShopifyPrice failed`);
          actionTaken = "rule_failed";
          actionDetail = `Rule "${rule.name}" triggered: price dropped ${Math.abs(changePercent).toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), but the Shopify price update failed. Check your Shopify access token has write_products permission.`;
        }
      } else if (rule.action === "notify_only") {
        const detail = `Alert sent: market price dropped ${Math.abs(changePercent).toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), exceeding your ${rule.thresholdPct}% drop threshold for rule "${rule.name}". No price changes were made.`;
        await sendAlerts(settings, product.shopifyProductTitle, "notified", detail, newPrice, previousPrice, changePercent);
        if (actionTaken === "nothing") {
          actionTaken = "notified";
          actionDetail = detail;
        }
      }
      continue;
    }

    // ── Price rise ───────────────────────────────────────────────────────────
    if (rule.ruleType === "price_rise" && changePercent >= (rule.thresholdPct ?? 0)) {
      console.log(`[PriceEngine] Price rise rule "${rule.name}" matched (${changePercent.toFixed(2)}% >= ${rule.thresholdPct}%) — action: ${rule.action}`);
      if (rule.action === "update_price") {
        const updated = await updateShopifyPrice(graphql, product.shopifyProductId, product.shopifyVariantId, newPrice);
        if (updated) {
          if (product.disabledByRule) {
            const invResult = await setShopifyInventory(graphql, product.shopifyVariantId, 1);
            if (invResult.ok) {
              await prisma.trackedProduct.update({
                where: { id: product.id },
                data: { disabledByRule: false },
              });
              actionTaken = "price_updated";
              actionDetail = `Shopify price raised to £${newPrice.toFixed(2)} to match the market. Price rose ${changePercent.toFixed(1)}% from £${previousPrice.toFixed(2)}, triggered by rule "${rule.name}" (threshold: ${rule.thresholdPct}%). Product was previously out of stock — inventory has been restored to 1.`;
            } else {
              console.error(`[PriceEngine] Price rise rule "${rule.name}": price updated but inventory restore failed: ${invResult.error}`);
              actionTaken = "rule_failed";
              actionDetail = `Rule "${rule.name}" raised the Shopify price to £${newPrice.toFixed(2)}, but the inventory restore failed so the product remains out of stock. Reason: ${invResult.error}`;
            }
          } else {
            actionTaken = "price_updated";
            actionDetail = `Shopify price raised to £${newPrice.toFixed(2)} to match the market. Price rose ${changePercent.toFixed(1)}% from £${previousPrice.toFixed(2)}, triggered by rule "${rule.name}" (threshold: ${rule.thresholdPct}%).`;
          }
        } else {
          console.error(`[PriceEngine] Price rise rule "${rule.name}" matched but updateShopifyPrice failed`);
          actionTaken = "rule_failed";
          actionDetail = `Rule "${rule.name}" triggered: price rose ${changePercent.toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), but the Shopify price update failed. Check your Shopify access token has write_products permission.`;
        }
      } else if (rule.action === "notify_only") {
        const detail = `Alert sent: market price rose ${changePercent.toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), exceeding your ${rule.thresholdPct}% rise threshold for rule "${rule.name}". No price changes were made.`;
        await sendAlerts(settings, product.shopifyProductTitle, "notified", detail, newPrice, previousPrice, changePercent);
        if (actionTaken === "nothing") {
          actionTaken = "notified";
          actionDetail = detail;
        }
      }
      continue;
    }

    // ── Notify only ──────────────────────────────────────────────────────────
    if (rule.ruleType === "notify" && Math.abs(changePercent) >= (rule.thresholdPct ?? 0)) {
      const detail = `Alert sent: market price moved ${changePercent >= 0 ? "+" : ""}${changePercent.toFixed(1)}% (from £${previousPrice.toFixed(2)} to £${newPrice.toFixed(2)}), exceeding your ±${rule.thresholdPct}% alert threshold for rule "${rule.name}". No price changes were made.`;
      await sendAlerts(settings, product.shopifyProductTitle, "notified", detail, newPrice, previousPrice, changePercent);
      if (actionTaken === "nothing") {
        actionTaken = "notified";
        actionDetail = detail;
      }
    }
  }

  return { actionTaken, actionDetail, appliedShopifyPrice };
}

// ── Main sync function ───────────────────────────────────────────────────────

export async function checkAndSyncProduct(
  product: TrackedProduct,
  rules: AutomationRule[],
  shop: string,
  graphql: AdminGraphql,
  settings: AlertSettings
): Promise<void> {
  const newPrice = await fetchMarketPrice(product);

  if (newPrice === null) {
    console.warn(`[PriceEngine] Could not fetch price for "${product.shopifyProductTitle}" — skipping`);
    return;
  }

  const lastMarketPrice = product.lastKnownPrice ?? product.baselinePrice ?? 0;

  // Compare against the actual Shopify store price so rules always fire when
  // there is a gap between market and store price, even after the first sync.
  const ruleBasePrice =
    product.shopifyCurrentPrice > 0 ? product.shopifyCurrentPrice : lastMarketPrice;

  const { actionTaken, actionDetail, appliedShopifyPrice } = await evaluateRules(
    product,
    newPrice,
    ruleBasePrice,
    rules,
    graphql,
    settings
  );

  const newShopifyPrice =
    actionTaken === "price_updated"
      ? newPrice
      : actionTaken === "floor_applied" && appliedShopifyPrice != null
      ? appliedShopifyPrice
      : undefined;

  await prisma.trackedProduct.update({
    where: { id: product.id },
    data: {
      lastKnownPrice: newPrice,
      lastCheckedAt: new Date(),
      ...(newShopifyPrice != null ? { shopifyCurrentPrice: newShopifyPrice } : {}),
    },
  });

  await prisma.priceLog.create({
    data: {
      storeId: product.storeId,
      trackedProductId: product.id,
      priceSource: product.priceSource,
      fetchedPrice: newPrice,
      previousPrice: ruleBasePrice > 0 ? ruleBasePrice : null,
      changePercent:
        ruleBasePrice > 0 ? ((newPrice - ruleBasePrice) / ruleBasePrice) * 100 : null,
      actionTaken,
      actionDetail,
    },
  });

  const ruleChangePct = ruleBasePrice > 0 ? ((newPrice - ruleBasePrice) / ruleBasePrice) * 100 : 0;
  const sign = ruleChangePct >= 0 ? "+" : "";
  console.log(
    `[PriceEngine] ${product.shopifyProductTitle}: store £${ruleBasePrice.toFixed(2)} / market £${newPrice.toFixed(2)} (${sign}${ruleChangePct.toFixed(1)}%) → ${actionTaken}`
  );
}

// ── Store-level sync ─────────────────────────────────────────────────────────

const activeSyncs = new Set<string>();

export async function runSyncForStore(storeId: string): Promise<void> {
  if (activeSyncs.has(storeId)) {
    console.warn(`[PriceEngine] Sync for store ${storeId} is already in progress — skipping duplicate run`);
    return;
  }
  activeSyncs.add(storeId);
  try {
    return await _runSyncForStore(storeId);
  } finally {
    activeSyncs.delete(storeId);
  }
}

async function _runSyncForStore(storeId: string): Promise<void> {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    include: {
      products: { where: { isActive: true, isPaused: false } },
      rules: { orderBy: { createdAt: "asc" } },
      settings: true,
    },
  });

  if (!store) {
    console.error(`[PriceEngine] Store ${storeId} not found`);
    return;
  }

  // Build the Shopify Admin GraphQL client using the stored offline session.
  // unauthenticated.admin() uses the Session table — no OAuth round-trip needed.
  let graphql: AdminGraphql;
  try {
    const { admin } = await unauthenticated.admin(store.shop);
    graphql = admin.graphql;
  } catch (error) {
    console.error(`[PriceEngine] No valid offline session for ${store.shop} — sync aborted:`, error);
    return;
  }

  const settings: AlertSettings = store.settings ?? {
    emailAlerts: false,
    alertEmail: null,
    slackWebhookUrl: null,
    discordWebhookUrl: null,
  };

  console.log(
    `[PriceEngine] Starting sync for ${store.shop} — ${store.products.length} active products`
  );

  for (const product of store.products) {
    await checkAndSyncProduct(product, store.rules, store.shop, graphql, settings);
    await new Promise((r) => setTimeout(r, 500));
  }

  await prisma.store.update({
    where: { id: storeId },
    data: { lastSyncAt: new Date() },
  });

  console.log(`[PriceEngine] Sync complete for ${store.shop}`);
}

export async function runSyncForAllStores(): Promise<void> {
  const stores = await prisma.store.findMany({
    select: { id: true, shop: true },
  });

  console.log(`[PriceEngine] Global sync starting — ${stores.length} store(s)`);

  for (const store of stores) {
    try {
      await runSyncForStore(store.id);
    } catch (error) {
      console.error(`[PriceEngine] Sync failed for ${store.shop}:`, error);
    }
  }
}
