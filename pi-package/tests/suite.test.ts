// Single Bun entry point. Pi extensions used as fixtures run in separate processes.
import "./unit/commands/router.ts";
import "./unit/interaction/review.ts";
import "./unit/interaction/delivery.ts";
import "./unit/permissions/schema.ts";
import "./unit/permissions/store.ts";
import "./unit/transport/client.ts";
import "./unit/transport/frame.ts";
import "./unit/read/response.ts";
import "./unit/discovery/response.ts";
import "./unit/web/provenance.ts";
import "./unit/web/schema.ts";
import "./unit/patch/schema.ts";
import "./unit/terminal/schema.ts";
import "./unit/agents/definition.ts";
import "./unit/agents/store.ts";
import "./unit/agents/guidance.ts";
import "./unit/secondary/job.ts";
import "./unit/secondary/generation.ts";
import "./unit/secondary/sessions.ts";
import "./unit/secondary/artifact.ts";
import "./unit/webfetch/document.ts";
import "./unit/webfetch/text.ts";

import "./integration/agents/guidance-wire.ts";
import "./integration/agents/generation-wire.ts";
import "./integration/agents/roles-wire.ts";
import "./integration/agents/launcher.ts";
import "./integration/plan/wire.ts";
import "./integration/questions/wire.ts";
import "./integration/interaction/delivery-wire.ts";
import "./integration/interaction/standing-wire.ts";
import "./integration/read/loadout.ts";
import "./integration/permissions/primary-wire.ts";
import "./integration/permissions/sources-wire.ts";
import "./integration/secondary/wire.ts";
import "./integration/secondary/catalog-wire.ts";
import "./integration/secondary/policy-wire.ts";
import "./integration/secondary/revocation-wire.ts";
import "./integration/secondary/sessions-wire.ts";
import "./integration/smoke.ts";

import "./integration/goals/wire.ts";

import "./integration/automation/pilot.ts";
