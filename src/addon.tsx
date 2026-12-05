import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AddonContext, AddonEnableFunction, AddonRouteLocation } from '@wealthfolio/addon-sdk';
import { ImportPage } from './pages/import-page';

// The host owns the add-on's React root and mounts the route component itself, without the add-on
// context, so the context is kept from enable time. Don't call createRoot here.
let addonCtx: AddonContext | undefined;

// After the add-on is disabled the host may still render the route once; show nothing then.
const AddonRoute = (_props: { location: AddonRouteLocation }) => {
  if (!addonCtx) return null;
  return (
    <QueryClientProvider client={addonCtx.api.query.getClient() as QueryClient}>
      <ImportPage />
    </QueryClientProvider>
  );
};

const enable: AddonEnableFunction = (ctx) => {
  addonCtx = ctx;

  // The route id must match `contributes.routes[].id` in manifest.json.
  ctx.router.add({
    id: 'pms-importer',
    path: '/addons/pms-importer',
    component: AddonRoute,
  });

  ctx.onDisable(() => {
    addonCtx = undefined;
  });
};

export default enable;
