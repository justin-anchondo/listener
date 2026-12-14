"use client";

import { useEffect, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Drawer, DrawerContent } from "@/components/ui/drawer";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { sendJson } from "@/lib/client/directory";

const ERRORS: Record<string, string> = {
  not_configured: "The server isn't set up to send to the portal.",
  not_linked: "Link this client to the portal in Client details first.",
  not_ended: "Share once the meeting has ended.",
  unreachable: "Couldn't reach the portal. Try again shortly.",
  rejected: "The portal refused the request. Check the shared secret on both sides.",
  not_found: "The portal has no client with this client's link name.",
  portal_error: "The portal had a problem. Try again shortly.",
};

type Visibility = "backstage" | "client";

/**
 * Share a meeting to the client portal (SPEC 6.7). The meeting's time always goes;
 * the summary, each decision, and each action item only when ticked.
 */
export function PortalShareSheet({
  open,
  onClose,
  onSent,
  url,
  hasSummary,
  decisions,
  items,
}: {
  open: boolean;
  onClose: () => void;
  onSent: () => void;
  url: string;
  hasSummary: boolean;
  decisions: string[];
  items: { id: string; title: string }[];
}) {
  const [summary, setSummary] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [pickedItems, setPickedItems] = useState<Set<string>>(new Set());
  const [visibility, setVisibility] = useState<Visibility>("backstage");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSummary(hasSummary);
    setPicked(new Set());
    setPickedItems(new Set());
    setVisibility("backstage");
    setError(null);
  }, [open, hasSummary]);

  const toggle = (set: Set<string>, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  };

  async function send() {
    setBusy(true);
    setError(null);
    const res = await sendJson(url, "POST", {
      summary: hasSummary && summary,
      decisions: [...picked],
      actionItemIds: [...pickedItems],
      visibility,
    });
    setBusy(false);
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return setError(ERRORS[body.error ?? ""] ?? "Couldn't send to the portal.");
    }
    onSent();
    onClose();
  }

  const row = "flex min-h-11 items-start gap-3 py-1.5 text-[15px] leading-snug";
  return (
    <Drawer open={open} onOpenChange={(o) => !o && onClose()}>
      <DrawerContent title="Send to client portal">
        <div className="flex flex-col gap-4 overflow-y-auto pb-2">
          <p className="text-[13px] text-muted-foreground">
            The meeting&apos;s date and hours always go. Transcripts, quotes, feedback, and speaker names never do.
          </p>
          {hasSummary && (
            <label className={row}>
              <Checkbox checked={summary} onCheckedChange={(v) => setSummary(v === true)} className="mt-0.5" />
              <span>Summary<span className="block text-[12px] text-muted-foreground">Purpose, summary, main points, and decisions, as a meeting note.</span></span>
            </label>
          )}
          {decisions.length > 0 && (
            <fieldset className="flex flex-col">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Log as decisions</legend>
              {decisions.map((d) => (
                <label key={d} className={row}>
                  <Checkbox checked={picked.has(d)} onCheckedChange={() => setPicked((s) => toggle(s, d))} className="mt-0.5" />
                  <span>{d}</span>
                </label>
              ))}
            </fieldset>
          )}
          {items.length > 0 && (
            <fieldset className="flex flex-col">
              <legend className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">Action items</legend>
              {items.map((it) => (
                <label key={it.id} className={row}>
                  <Checkbox checked={pickedItems.has(it.id)} onCheckedChange={() => setPickedItems((s) => toggle(s, it.id))} className="mt-0.5" />
                  <span>{it.title}</span>
                </label>
              ))}
            </fieldset>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] text-muted-foreground">Who sees it in the portal</span>
            <SegmentedControl<Visibility>
              value={visibility}
              onChange={setVisibility}
              fullWidth
              options={[{ value: "backstage", label: "Only me" }, { value: "client", label: "Client too" }]}
              aria-label="Who sees it in the portal"
            />
          </div>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <button
            type="button"
            disabled={busy}
            onClick={() => void send()}
            className="min-h-12 w-full rounded-xl bg-primary text-[15px] font-semibold text-primary-foreground disabled:opacity-40"
          >
            {busy ? "Sending…" : "Send"}
          </button>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
