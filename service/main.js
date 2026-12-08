// A probe service: every answer says which build and which tunnel (version) served it, so the e2e driver can tell
// whether an invocation stayed on the version it started on.
import * as restate from "@restatedev/restate-sdk";
import { connectTunnel } from "@restatedev/restate-sdk-tunnel";

const servedBy = () => ({ build: process.env.BUILD_ID, tunnel: process.env.RESTATE_INPROC_TUNNEL_NAME });

const probe = restate.service({
  name: "Probe",
  handlers: {
    whoami: async () => servedBy(),
    sleepy: async (ctx, seconds) => {
      const started = await ctx.run("started", servedBy);
      await ctx.sleep({ seconds });
      return { started, finished: servedBy() };
    },
  },
});

const connection = connectTunnel({ services: [probe], authToken: process.env.RESTATE_TUNNEL_API_KEY });
connection.ready.then(() => console.log(`tunnel ready: ${connection.deploymentUrl} build=${process.env.BUILD_ID}`));
