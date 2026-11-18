// @vitest-environment jsdom
/**
 * 设置弹窗运行时分区冒烟（β3 M4，spec §8.4）：拉取渲染、原生控件写指令、
 * 数字类型纪律、configChanged 信号重拉、加载失败空态。
 *
 * 配对回程由 UiFakeCarrier 的 configData 自动产出，组件仍走真实
 * configNamespaces/configGet/configResult 等待链路，不绕过 ClientStore。
 */
import { afterEach, describe, expect, it } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RuntimeCommand } from "../../../../src/v2/contract/commands.js";
import { ClientStore } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import { StoreContext } from "../../../../src/entrypoints/web/client/src/store-context.js";
import { SettingsModal } from "../../../../src/entrypoints/web/client/src/components/settings-modal.js";
import { resetSettingsForTests } from "../../../../src/entrypoints/web/client/src/lib/settings.js";
import { UiFakeCarrier } from "./support/fake-carrier.js";

/** 配置查询必失败的载体：模拟 config 脏腑离线，验证分区错误条。 */
class FailingConfigCarrier extends UiFakeCarrier {
  override async send(command: RuntimeCommand): Promise<void> {
    this.commands.push(command);
    if (command.kind === "configNamespaces" || command.kind === "configGet") {
      throw new Error("配置脏腑离线");
    }
  }
}

function renderModal(carrier: UiFakeCarrier): ClientStore {
  const store = new ClientStore(carrier);
  render(
    <StrictMode>
      <StoreContext.Provider value={store}>
        <SettingsModal open={true} onClose={() => {}} />
      </StoreContext.Provider>
    </StrictMode>,
  );
  return store;
}

/** 收窄已发出的 configSet 指令，按 key 取最近一条的值。 */
function lastSetValue(commands: RuntimeCommand[], key: string): unknown {
  const sets = commands.filter(
    (command): command is Extract<RuntimeCommand, { kind: "configSet" }> =>
      command.kind === "configSet" && command.key === key,
  );
  return sets.at(-1)?.value;
}

afterEach(() => {
  cleanup();
  resetSettingsForTests();
});

describe("v2 web client 运行时配置分区：拉取与控件", () => {
  it("按 namespace 分组渲染：布尔给复选框、字符串/数字给输入框、复杂值只读 JSON", async () => {
    const carrier = new UiFakeCarrier();
    carrier.configData = {
      observability: {
        ringSize: 512,
        verbose: false,
        name: "demo",
        nested: { a: 1 },
        ratio: 1.5,
      },
    };
    renderModal(carrier);

    expect(await screen.findByText("observability")).toBeTruthy();

    const verbose = screen.getByLabelText("verbose") as HTMLInputElement;
    expect(verbose.type).toBe("checkbox");
    expect(verbose.checked).toBe(false);

    expect((screen.getByLabelText("name") as HTMLInputElement).value).toBe("demo");
    expect((screen.getByLabelText("ringSize") as HTMLInputElement).value).toBe("512");

    // 复杂值没有可编辑控件，只在 <pre> 里给缩进 JSON。
    expect(screen.queryByLabelText("nested")).toBeNull();
    expect(screen.getByText(/"a": 1/).tagName).toBe("PRE");

    // 数据归属提示必须明说服务端，避免与外观分区的本机存储混淆。
    expect(screen.getByText(/数据归属服务端 config 脏腑/)).toBeTruthy();
  });

  it("没有 namespace 时显空态说明", async () => {
    const carrier = new UiFakeCarrier();
    renderModal(carrier);
    expect(await screen.findByText(/当前没有可配置的 namespace/)).toBeTruthy();
  });

  it("加载失败显错误条，外观分区不受影响", async () => {
    const carrier = new FailingConfigCarrier();
    renderModal(carrier);

    expect(await screen.findByText(/运行时配置读取失败：配置脏腑离线/)).toBeTruthy();
    // 外观分区的五个下拉依旧可用。
    expect(screen.getAllByRole("combobox")).toHaveLength(5);
  });
});

describe("v2 web client 运行时配置分区：写指令与对账", () => {
  it("复选框与文本/数字改动即时发 configSet，数字非法时就地拦截不发指令", async () => {
    const carrier = new UiFakeCarrier();
    carrier.configData = {
      observability: { ringSize: 512, verbose: false, name: "demo" },
    };
    renderModal(carrier);
    await screen.findByText("observability");

    fireEvent.click(screen.getByLabelText("verbose"));
    await waitFor(() => expect(lastSetValue(carrier.commands, "verbose")).toBe(true));

    fireEvent.change(screen.getByLabelText("name"), { target: { value: "prod" } });
    await waitFor(() => expect(lastSetValue(carrier.commands, "name")).toBe("prod"));

    fireEvent.change(screen.getByLabelText("ringSize"), { target: { value: "256" } });
    await waitFor(() => expect(lastSetValue(carrier.commands, "ringSize")).toBe(256));

    fireEvent.change(screen.getByLabelText("ringSize"), { target: { value: "abc" } });
    expect(await screen.findByText("请输入数字")).toBeTruthy();
    // 非法输入后 ringSize 的最后一条写指令仍是合法的 256，坏值没出过浏览器。
    expect(lastSetValue(carrier.commands, "ringSize")).toBe(256);
  });

  it("configChanged 帧触发对应 namespace 重拉，输入框与服务端新值对账", async () => {
    const carrier = new UiFakeCarrier();
    carrier.configData = { observability: { ringSize: 512 }, other: { keep: 1 } };
    renderModal(carrier);
    await screen.findByText("observability");

    const configGets = () =>
      carrier.commands.filter((command) => command.kind === "configGet").length;
    const before = configGets();
    expect(before).toBeGreaterThan(0);

    // 模拟服务端落盘后广播：假数据先改，帧到达后组件重拉才能取到新值。
    carrier.configData.observability.ringSize = 256;
    act(() => carrier.emitFrame(7, "configChanged", { namespace: "observability" }));

    await waitFor(() =>
      expect((screen.getByLabelText("ringSize") as HTMLInputElement).value).toBe("256"),
    );
    // 只重拉变化的 namespace：other 的值没被波及，configGet 增量恰为一条。
    expect(configGets()).toBe(before + 1);
    const lastGet = carrier.commands.filter((c) => c.kind === "configGet").at(-1);
    expect(lastGet).toMatchObject({ namespace: "observability" });
  });
});
