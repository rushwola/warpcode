/**
 * 系统设置弹窗（IDEA Settings 的 web 形态；β2 分区字号，β3 增运行时配置分区）。
 *
 * 两个分区的数据归属刻意不同：
 *   - 外观·字号是纯客户端事实，经 settings store 即时生效并持久化在本机浏览器，
 *     不发任何 carrier 指令，服务端对它的存在零感知；
 *   - 运行时配置（RuntimeConfigSection）的真相在服务端 config 脏腑，读写都走指令通道。
 * 交互对齐桌面习惯：Esc / 点遮罩 / 关闭按钮三种退出；改动即时应用——弹窗背后整个
 * 界面就是活预览，不需要"应用/保存"按钮。
 *
 * 分区语义（与 lib/settings.ts 的继承链严格同构）：
 *   全局档写 :root；四个区域档写各自容器，选"跟随"则删 inline 变量回到 CSS 继承；
 *   输入区嵌套在主区内，跟随链会穿过主区（resolveEffectiveScale 已体现这一点，
 *   故预览像素与 DOM 实际渲染一致，不会预览骗人）。
 */
import { useEffect } from "react";
import {
  DEFAULT_SETTINGS,
  FONT_SCALE_OPTIONS,
  REGION_IDS,
  resolveEffectiveScale,
  updateSettings,
  type RegionId,
} from "../lib/settings.js";
import { useSettings } from "../lib/use-settings.js";
import { RuntimeConfigSection } from "./runtime-config-section.js";
import styles from "./settings-modal.module.css";

export interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
}

/** 区域行的中文名与说明；顺序即弹窗展示顺序，也是从外到内的容器层次。 */
const REGION_LABELS: Record<RegionId, string> = {
  sidebar: "左侧导航",
  main: "主区域（会话 / 装配树）",
  composer: "用户输入区",
  drawer: "右侧抽屉",
};

/** select 里"跟随"哨兵值：空串不是合法档位 id，天然与五档枚举区分。 */
const FOLLOW_VALUE = "";

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const settings = useSettings();

  // Esc 关闭：只在 open 期间挂 keydown，常态界面不平白多一个全局监听。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  // 关闭态直接不挂载：内部控件不占可访问性树，监听也已随 effect 清理。
  if (!open) return null;

  const globalOption = resolveEffectiveScale(settings);

  return (
    <div
      className={styles.backdrop}
      role="presentation"
      // 点遮罩退出；弹窗本体 stopPropagation，避免内部点击误关。
      onClick={onClose}
    >
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="系统设置"
        onClick={(event) => event.stopPropagation()}
      >
        <header className={styles.header}>
          <span className={styles.title}>系统设置</span>
          <button
            type="button"
            className={styles.closeBtn}
            title="关闭（Esc）"
            aria-label="关闭设置"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>外观 · 字号</h2>

          <div className={styles.grid}>
            {/* 全局行：没有"跟随"选项，它本身就是跟随链的终点。 */}
            <div className={styles.row}>
              <label className={styles.rowLabel} htmlFor="setting-font-global">
                全局字体
              </label>
              <select
                id="setting-font-global"
                className={styles.select}
                value={settings.fontScaleId}
                onChange={(event) => updateSettings({ fontScaleId: event.target.value })}
              >
                {FONT_SCALE_OPTIONS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}（{option.scale.toFixed(2)}×）
                  </option>
                ))}
              </select>
              <span
                className={styles.preview}
                style={{ fontSize: `calc(15px * ${globalOption.scale})` }}
                aria-hidden="true"
              >
                Aa {globalOption.bodyPx}px
              </span>
            </div>

            {REGION_IDS.map((region) => {
              const explicit = settings.regions[region];
              const effective = resolveEffectiveScale(settings, region);
              return (
                <div className={styles.row} key={region}>
                  <label className={styles.rowLabel} htmlFor={`setting-font-${region}`}>
                    {REGION_LABELS[region]}
                  </label>
                  <select
                    id={`setting-font-${region}`}
                    className={styles.select}
                    value={explicit ?? FOLLOW_VALUE}
                    onChange={(event) =>
                      updateSettings({
                        regions: {
                          [region]: event.target.value === FOLLOW_VALUE ? null : event.target.value,
                        },
                      })
                    }
                  >
                    {/* 跟随项动态显示当前实际继承到的倍率（含 composer 穿过 main 的场景），
                        让"跟随"不是黑盒。 */}
                    <option value={FOLLOW_VALUE}>
                      跟随{region === "composer" ? "主区域 / 全局" : "全局"}（当前{" "}
                      {effective.scale.toFixed(2)}×）
                    </option>
                    {FONT_SCALE_OPTIONS.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}（{option.scale.toFixed(2)}×）
                      </option>
                    ))}
                  </select>
                  {/* 预览按"实际生效像素"排版，含继承解析，composer 穿过 main 的场景也准确。 */}
                  <span
                    className={styles.preview}
                    style={{ fontSize: `calc(15px * ${effective.scale})` }}
                    aria-hidden="true"
                  >
                    Aa {effective.bodyPx}px
                  </span>
                </div>
              );
            })}
          </div>

          <p className={styles.hint}>
            区域选「跟随」时继承上一级（输入区嵌套在主区域内，会先跟随主区域）；改动即时生效并保存在
            本机浏览器，不产生网络请求、不影响服务端，刷新后保持。
          </p>
        </section>

        <RuntimeConfigSection />

        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() =>
              updateSettings({
                fontScaleId: DEFAULT_SETTINGS.fontScaleId,
                regions: { ...DEFAULT_SETTINGS.regions },
              })
            }
          >
            恢复默认
          </button>
          <button type="button" className={styles.primaryBtn} onClick={onClose}>
            完成
          </button>
        </footer>
      </div>
    </div>
  );
}
