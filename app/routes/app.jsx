import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import { ensureRentableQuantityDefinition } from "../services/metafield-definition.server";
import { syncPendingMetafields } from "../services/rental-config.server";
import { ensureRentalDepositSetup } from "../services/rental-deposit.server";
import { getOrCreateShop } from "../services/shop.server";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  ensureRentableQuantityDefinition(admin, session.shop).catch((e) => {
    console.error("[app] rentable quantity definition", e);
  });
  ensureRentalDepositSetup(admin, session.shop).catch((e) => {
    console.error("[app] rental deposit setup", e);
  });
  getOrCreateShop(session.shop)
    .then((shop) => syncPendingMetafields(admin, shop.id))
    .catch((e) => {
      console.error("[app] metafield sync", e);
    });

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData();

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Home</s-link>
        <s-link href="/app/link">Link Products</s-link>
        <s-link href="/app/bookings">Bookings</s-link>
        <s-link href="/app/guide">Guide</s-link>
        {/* <s-link href="/app/settings">Settings</s-link> */}
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
