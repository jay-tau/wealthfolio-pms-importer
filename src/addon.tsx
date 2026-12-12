import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AddonContext, AddonEnableFunction, AddonRouteLocation } from '@wealthfolio/addon-sdk';
import { spawnAnalysisWorker } from './analysis/spawn';
import { hostDeps, sdkPort, type HostDeps } from './host/index';
import { ImportPage } from './pages/import-page';

// The host owns the add-on's React root and mounts the route component itself, without the add-on
// context, so the context is kept from enable time. Don't call createRoot here.
let addonCtx: AddonContext | undefined;
/** The host layer on this add-on's SDK, made once at enable time: one lock queue and one record of holds for the session. */
let deps: HostDeps | undefined;

// After the add-on is disabled the host may still render the route once; show nothing then.
const AddonRoute = (_props: { location: AddonRouteLocation }) => {
  if (!addonCtx || !deps) return null;
  return (
    <QueryClientProvider client={addonCtx.api.query.getClient() as QueryClient}>
      <ImportPage deps={deps} spawn={spawnAnalysisWorker} />
    </QueryClientProvider>
  );
};

const enable: AddonEnableFunction = (ctx) => {
  addonCtx = ctx;
  deps = hostDeps(sdkPort(ctx.api, ctx.assets?.getBlob, ctx.assets?.has));

  // The route id must match `contributes.routes[].id` in manifest.json.
  ctx.router.add({
    id: 'pms-importer',
    path: '/addons/pms-importer',
    component: AddonRoute,
  });

  ctx.onDisable(() => {
    addonCtx = undefined;
    deps = undefined;
  });
};

export default enable;
