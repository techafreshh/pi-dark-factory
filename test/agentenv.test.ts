import { describe, expect, test } from "bun:test";
import { agentEnv } from "../src/agentenv";

// the variable NAMES the live pi-factoryd ran with (2026-11-09, values never read)
const live = {
  BOXD_API_KEY: "s", DARK_FACTORY_LAPTOP_KEY: "s", FACTORYD_PORT: "8077", FACTORY_API_KEY: "s",
  GH_TOKEN: "s", GITHUB_TOKEN: "s", HOME: "/home/factory", INSTABOX_API_KEY: "s", INVOCATION_ID: "x",
  JOURNAL_STREAM: "x", LANG: "C.UTF-8", LOGNAME: "factory", MEMORY_PRESSURE_WATCH: "x",
  MEMORY_PRESSURE_WRITE: "x", PATH: "/usr/bin", PI_FACTORY_STATE: "/home/factory/state", SHELL: "/bin/bash",
  SYSTEMD_EXEC_PID: "1", TINYFISH_API_KEY: "s", USER: "factory",
};

describe("agentEnv (what an agent-run process may see)", () => {
  test("the live daemon env reduces to the runtime basics, the web key and the repo's pass_env", () => {
    const env = agentEnv(["GITHUB_TOKEN", "ZAI_API_KEY"], live);
    expect(Object.keys(env).sort()).toEqual(["GITHUB_TOKEN", "HOME", "LANG", "LOGNAME", "PATH", "SHELL", "TINYFISH_API_KEY", "USER"]);
  });

  test("prefix families pass (locale, XDG, node, CA bundle, docker client); unknown names never do", () => {
    const env = agentEnv([], {
      LC_ALL: "C", XDG_RUNTIME_DIR: "/run/user/1001", NODE_EXTRA_CA_CERTS: "/ca.pem",
      SSL_CERT_FILE: "/ca.pem", DOCKER_HOST: "unix:///x", NEW_SECRET_TOKEN: "s", undef: undefined,
    });
    expect(Object.keys(env).sort()).toEqual(["DOCKER_HOST", "LC_ALL", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "XDG_RUNTIME_DIR"]);
  });

  test("the Docker Cloud PAT never rides the DOCKER_ prefix into agent-run code", () => {
    const env = agentEnv([], { DOCKER_HOST: "unix:///x", DOCKER_ID: "me", DOCKER_PAT: "s3cret" });
    expect(env.DOCKER_HOST).toBe("unix:///x");
    expect(env.DOCKER_ID).toBe("me");
    expect(env.DOCKER_PAT).toBeUndefined();
  });

  test("always:false drops the force-keys — for non-agent callers (penthera, host-tools, the e2e suite)", () => {
    const source = { TINYFISH_API_KEY: "s", PATH: "/bin" };
    expect(agentEnv([], source).TINYFISH_API_KEY).toBe("s"); // agent stages keep it
    expect(agentEnv([], source, { always: false }).TINYFISH_API_KEY).toBeUndefined();
    expect(agentEnv([], source, { always: false }).PATH).toBe("/bin"); // the base still rides
  });

  test("per-repo secrets overlay from the repo's record — the file is truth, never the host env", () => {
    const live = { PATH: "/bin", STRIPE_KEY: "host-value", GITHUB_TOKEN: "gh" };
    const env = agentEnv(["GITHUB_TOKEN"], live, { secrets: { STRIPE_KEY: "sk_repo", EMPTY: "" } });
    expect(env.STRIPE_KEY).toBe("sk_repo"); // the 600-mode file wins over a same-named host var
    expect(env.GITHUB_TOKEN).toBe("gh");
    expect(env.EMPTY).toBeUndefined(); // an empty value exports nothing
    // a secret rides even when pass_env never lists it (writing the file IS the opt-in)
    expect(agentEnv([], {}, { secrets: { RESEND_KEY: "r" } }).RESEND_KEY).toBe("r");
  });

  test("the DENY list still holds for a hand-edited secrets file", () => {
    expect(agentEnv([], {}, { secrets: { DOCKER_PAT: "s3cret" } }).DOCKER_PAT).toBeUndefined();
  });
});
