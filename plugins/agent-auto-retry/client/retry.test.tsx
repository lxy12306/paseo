// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type {
  PluginClientContext,
  PluginComposerPillItemContribution,
  PluginComposerPillItemProps,
  PluginPaseoApi,
} from "@getpaseo/plugin/client";
import {
  PaseoApiProvider,
  PluginClientStateProvider,
  PluginTranslationProvider,
  PluginTranslationRuntime,
  type PluginClientStateSource,
} from "@getpaseo/plugin/client/host";
import type { ComposerPillProps } from "@getpaseo/plugin/client/ui";
import { afterEach, expect, test, vi } from "vitest";
import contribute from "../index.client.js";
import { enabledKey } from "../shared/settings.js";

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: ({ onPress, label, title }: ComposerPillProps) => (
    <button type="button" onClick={onPress} title={title}>
      {label}
    </button>
  ),
}));

function fixture() {
  const setMetadata = vi.fn();
  const ref = vi.fn(() => ({ setMetadata }));
  const paseo = { agents: { ref } } as unknown as PluginPaseoApi;
  const source = {
    subscribe: () => () => {},
    getAgent: (id: string) => ({
      id,
      status: "running",
      metadata: id === "enabled" ? { [enabledKey]: true } : {},
      labels: id === "worker" ? { "agent-orchestration/run": "run" } : {},
      background: id === "background",
    }),
  } as unknown as PluginClientStateSource;
  return { paseo, source, setMetadata, ref };
}

afterEach(cleanup);

test("toggle only the selected running conversation and hide for managed agents", () => {
  const addComposerPillItem = vi.fn((_item: PluginComposerPillItemContribution) => vi.fn());
  contribute({ addComposerPillItem } as unknown as PluginClientContext);
  const { Component } = addComposerPillItem.mock.calls[0][0];
  const runtime = new PluginTranslationRuntime({
    getLocale: () => "zh-CN",
    subscribe: () => () => {},
  });
  const { paseo, source, setMetadata, ref } = fixture();
  function pill(agentId: string) {
    return (
      <PaseoApiProvider paseo={paseo}>
        <PluginClientStateProvider source={source}>
          <PluginTranslationProvider runtime={runtime}>
            <Component {...({ agentId } as PluginComposerPillItemProps)} />
          </PluginTranslationProvider>
        </PluginClientStateProvider>
      </PaseoApiProvider>
    );
  }
  const view = render(pill("running"));
  fireEvent.click(screen.getByRole("button", { name: "自动重试 · 关" }));
  expect(ref).toHaveBeenLastCalledWith("running");
  expect(setMetadata).toHaveBeenLastCalledWith({ [enabledKey]: true });
  view.rerender(pill("enabled"));
  fireEvent.click(screen.getByRole("button", { name: "自动重试 · 开" }));
  expect(ref).toHaveBeenLastCalledWith("enabled");
  expect(setMetadata).toHaveBeenLastCalledWith({ [enabledKey]: null });
  for (const id of ["worker", "background"]) {
    view.rerender(pill(id));
    expect(screen.queryByRole("button")).toBeNull();
  }
  view.unmount();
  runtime.dispose();
});
