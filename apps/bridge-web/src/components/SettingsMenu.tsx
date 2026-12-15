import { Settings } from "lucide-react";
import { useId } from "react";
import { useI18n } from "../i18n";

interface Props {
  hideArchived: boolean;
  onHideArchived(value: boolean): void;
  hideQoderAgentChats: boolean;
  onHideQoderAgentChats(value: boolean): void;
}

export function SettingsMenu({
  hideArchived,
  onHideArchived,
  hideQoderAgentChats,
  onHideQoderAgentChats,
}: Props) {
  const { lang, setLang, t } = useI18n();
  const panel = useId();
  return (
    <>
      <button
        type="button"
        className="ghost square-button settings-trigger"
        title={t("settings")}
        aria-label={t("settings")}
        popoverTarget={panel}
      >
        <Settings aria-hidden="true" />
      </button>
      <fieldset id={panel} className="settings-panel" popover="auto" aria-label={t("settings")}>
        <label className="settings-row">
          {t("interfaceLanguage")}
          <select
            value={lang}
            onChange={(event) => setLang(event.target.value === "en" ? "en" : "zh")}
          >
            <option value="zh">中文</option>
            <option value="en">English</option>
          </select>
        </label>
        <label className="settings-row">
          {t("hideArchived")}
          <input
            type="checkbox"
            checked={hideArchived}
            onChange={(event) => onHideArchived(event.target.checked)}
          />
        </label>
        <label className="settings-row">
          {t("hideQoderAgentChats")}
          <input
            type="checkbox"
            checked={hideQoderAgentChats}
            onChange={(event) => onHideQoderAgentChats(event.target.checked)}
          />
        </label>
      </fieldset>
    </>
  );
}
