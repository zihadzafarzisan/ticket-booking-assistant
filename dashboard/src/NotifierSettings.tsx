import { useEffect, useRef, useState, type FormEvent } from "react";
import type { NotifierStatus } from "../../bot/src/contracts";
import { api } from "./api";
import { Icon } from "./icons";

interface SettingsResponse {
  notifier?: NotifierStatus;
}

interface TestResponse {
  sent: boolean;
  channels: string[];
  errors: string[];
  status: NotifierStatus;
}

export function NotifierSettings() {
  const [status, setStatus] = useState<NotifierStatus>();
  const [webhookUrl, setWebhookUrl] = useState("");
  const [telegramBotToken, setTelegramBotToken] = useState("");
  const [telegramChatId, setTelegramChatId] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const dirtyChatId = useRef(false);

  useEffect(() => {
    let active = true;
    void api<SettingsResponse>("/settings")
      .then((value) => {
        if (!active || !value.notifier) return;
        setStatus(value.notifier);
        if (!dirtyChatId.current) {
          setTelegramChatId(value.notifier.telegramChatId || "");
        }
      })
      .catch((error) => {
        if (active) {
          setNotice({
            text:
              (error as Error).message ||
              "Could not load bot notification settings.",
            error: true,
          });
        }
      });
    return () => {
      active = false;
    };
  }, []);

  const update = async (
    key: string,
    body: Record<string, unknown>,
    successText: string,
  ): Promise<boolean> => {
    setBusy(key);
    setNotice(undefined);
    try {
      const next = await api<NotifierStatus>("/settings/notifier", body);
      setStatus(next);
      dirtyChatId.current = false;
      setTelegramChatId(next.telegramChatId || "");
      setNotice({ text: successText });
      return true;
    } catch (error) {
      setNotice({ text: (error as Error).message, error: true });
      return false;
    } finally {
      setBusy("");
    }
  };

  const saveWebhook = (event: FormEvent) => {
    event.preventDefault();
    void update(
      "webhook",
      { webhookUrl },
      "Webhook saved. Cinebot will post an alert whenever seats are found.",
    ).then((ok) => {
      if (ok) setWebhookUrl("");
    });
  };

  const saveTelegram = (event: FormEvent) => {
    event.preventDefault();
    void update(
      "telegram",
      { telegramBotToken, telegramChatId },
      "Telegram bot saved. Cinebot will message you when seats are found.",
    ).then((ok) => {
      if (ok) setTelegramBotToken("");
    });
  };

  const sendTest = async () => {
    setBusy("test");
    setNotice(undefined);
    try {
      const result = await api<TestResponse>("/settings/notifier/test", {});
      setStatus(result.status);
      if (result.sent) {
        setNotice({
          text: `Test notification sent via ${result.channels.join(", ")}.`,
        });
      } else if (result.errors.length) {
        setNotice({
          text: `Test notification failed: ${result.errors.join("; ")}`,
          error: true,
        });
      } else {
        setNotice({
          text: "No notification channels are enabled (or notifications are silenced).",
          error: true,
        });
      }
    } catch (error) {
      setNotice({ text: (error as Error).message, error: true });
    } finally {
      setBusy("");
    }
  };

  const enabled = status?.enabled ?? true;
  const desktop = status?.desktop ?? true;
  const sound = status?.sound ?? true;

  return (
    <section className="panel settings-card" data-testid="bot-notifier-card">
      <div className="settings-title">
        <span className="settings-symbol amber">
          <Icon name="bolt" size={23} />
        </span>
        <div>
          <h2>Bot seat notifier</h2>
          <p>
            Fires directly from the bot whenever seats are found or locked —
            even if this browser tab is minimized or closed.
          </p>
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>Enable bot notifications</strong>
          <p>Notify automatically on seats found, locked, or login/CAPTCHA.</p>
        </div>
        <label className="switch">
          <input
            aria-label="Enable bot notifications"
            type="checkbox"
            checked={enabled}
            disabled={!!busy || !status}
            onChange={(e) =>
              void update(
                "enabled",
                { enabled: e.target.checked },
                e.target.checked
                  ? "Bot notifications enabled."
                  : "Bot notifications paused.",
              )
            }
          />
          <span />
        </label>
      </div>

      <div className="setting-line">
        <div>
          <strong>OS desktop popup</strong>
          <p>Native Windows/OS alert toast when seats are found.</p>
        </div>
        <label className="switch">
          <input
            aria-label="OS desktop popup"
            type="checkbox"
            checked={desktop}
            disabled={!enabled || !!busy || !status}
            onChange={(e) =>
              void update(
                "desktop",
                { desktop: e.target.checked },
                e.target.checked
                  ? "OS desktop popup enabled."
                  : "OS desktop popup disabled.",
              )
            }
          />
          <span />
        </label>
      </div>

      <div className="setting-line">
        <div>
          <strong>System sound chime</strong>
          <p>Plays an audible PC chime directly from the bot process.</p>
        </div>
        <label className="switch">
          <input
            aria-label="System sound chime"
            type="checkbox"
            checked={sound}
            disabled={!enabled || !!busy || !status}
            onChange={(e) =>
              void update(
                "sound",
                { sound: e.target.checked },
                e.target.checked
                  ? "System sound chime enabled."
                  : "System sound chime disabled.",
              )
            }
          />
          <span />
        </label>
      </div>

      <form className="settings-form" onSubmit={saveWebhook}>
        <label className="field">
          <span>
            Webhook URL{" "}
            <small className="muted">
              (optional · Discord, Slack, ntfy.sh, or custom HTTPS)
            </small>
          </span>
          <input
            type="url"
            placeholder={
              status?.webhookConfigured
                ? `Configured (${status.webhookHost}) — paste a new URL to replace`
                : "https://discord.com/api/webhooks/..."
            }
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
          />
        </label>
        <div className="action-row">
          <button
            className="button secondary compact"
            type="submit"
            disabled={!webhookUrl.trim() || !!busy || !status}
          >
            {busy === "webhook" ? "Saving…" : "Save webhook"}
          </button>
          {status?.webhookConfigured && (
            <button
              className="button secondary compact"
              type="button"
              disabled={!!busy || !status}
              onClick={() =>
                void update(
                  "clearWebhook",
                  { clearWebhook: true },
                  "Webhook removed.",
                )
              }
            >
              Remove webhook
            </button>
          )}
        </div>
      </form>

      <form className="settings-form" onSubmit={saveTelegram}>
        <div className="form-row">
          <label className="field">
            <span>
              Telegram Bot Token <small className="muted">(optional)</small>
            </span>
            <input
              type="password"
              autoComplete="off"
              placeholder={
                status?.telegramConfigured
                  ? "Saved — enter new token to replace"
                  : "123456789:ABCdef..."
              }
              value={telegramBotToken}
              onChange={(e) => setTelegramBotToken(e.target.value)}
            />
          </label>
          <label className="field">
            <span>
              Telegram Chat ID <small className="muted">(numeric)</small>
            </span>
            <input
              type="text"
              placeholder="e.g. 987654321"
              value={telegramChatId}
              onChange={(e) => {
                dirtyChatId.current = true;
                setTelegramChatId(e.target.value);
              }}
            />
          </label>
        </div>
        <div className="action-row">
          <button
            className="button secondary compact"
            type="submit"
            disabled={
              (!telegramBotToken.trim() && !status?.telegramConfigured) ||
              !telegramChatId.trim() ||
              !!busy ||
              !status
            }
          >
            {busy === "telegram" ? "Saving…" : "Save Telegram"}
          </button>
          {status?.telegramConfigured && (
            <button
              className="button secondary compact"
              type="button"
              disabled={!!busy || !status}
              onClick={() =>
                void update(
                  "clearTelegram",
                  { clearTelegram: true },
                  "Telegram settings cleared.",
                )
              }
            >
              Clear Telegram
            </button>
          )}
          <button
            className="button primary compact"
            type="button"
            data-testid="test-notifier-btn"
            disabled={!!busy || !status}
            onClick={() => void sendTest()}
          >
            <Icon name="bell" size={14} />
            {busy === "test" ? "Sending…" : "Send test alert"}
          </button>
        </div>
      </form>

      {status?.lastSentAt && (
        <small className="muted">
          Last alert: {status.lastEvent || "Sent"} (
          {status.lastChannels?.join(", ") || "none"})
        </small>
      )}
      {notice && (
        <p
          className={`settings-notice ${notice.error ? "error" : ""}`}
          role={notice.error ? "alert" : "status"}
        >
          {notice.text}
        </p>
      )}
    </section>
  );
}
