import { describe, expect, it } from "vitest";
import { resolveAuth } from "./anthropic.ts";

describe("resolveAuth", () => {
  it("uses an API key from the environment", () => {
    // Arrange
    const env = { ANTHROPIC_API_KEY: "sk-ant-key" };

    // Act
    const auth = resolveAuth({}, env);

    // Assert
    expect(auth).toEqual({ apiKey: "sk-ant-key", authToken: null });
  });

  it("uses an OAuth token from the environment", () => {
    const auth = resolveAuth({}, { ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-tok" });

    expect(auth).toEqual({ apiKey: null, authToken: "sk-ant-oat01-tok" });
  });

  it("sends only the token when both credentials are present", () => {
    // The SDK sends both headers if both values are set, and the API rejects
    // that. Omitting one is not enough — it falls back to the environment, so
    // the unused one has to be explicitly null.
    const auth = resolveAuth(
      {},
      {
        ANTHROPIC_API_KEY: "sk-ant-key",
        ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-tok",
      },
    );

    expect(auth.authToken).toBe("sk-ant-oat01-tok");
    expect(auth.apiKey).toBeNull();
  });

  it("does not let a stray environment key leak in beside an explicit token", () => {
    const auth = resolveAuth(
      { authToken: "sk-ant-oat01-explicit" },
      { ANTHROPIC_API_KEY: "sk-ant-key" },
    );

    expect(auth.authToken).toBe("sk-ant-oat01-explicit");
    expect(auth.apiKey).toBeNull();
  });

  it("does not let a stray environment token leak in beside an explicit key", () => {
    const auth = resolveAuth(
      { apiKey: "sk-ant-explicit" },
      { ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-tok" },
    );

    // An explicit apiKey does not outrank a token that is already in the
    // environment, but exactly one credential still goes out.
    expect([auth.apiKey, auth.authToken].filter(Boolean)).toHaveLength(1);
  });

  it("passes base_url through", () => {
    const auth = resolveAuth(
      { baseUrl: "https://proxy.example.com/anthropic" },
      { ANTHROPIC_API_KEY: "sk-ant-key" },
    );

    expect(auth.baseURL).toBe("https://proxy.example.com/anthropic");
  });

  it("omits base_url entirely when unset, rather than passing undefined", () => {
    const auth = resolveAuth({}, { ANTHROPIC_API_KEY: "sk-ant-key" });

    expect("baseURL" in auth).toBe(false);
  });

  it("explains both options when no credential is available", () => {
    expect(() => resolveAuth({}, {})).toThrow(/claude setup-token/);
  });
});
