"use client";

import { useRef, useState } from "react";
import { X } from "@phosphor-icons/react";
import { ActionButton, CardMenu, MenuCheck } from "@/components/ModuleCard";
import type { ModuleDescriptor, ModuleProps } from "./types";

interface MediaConfig {
  /** Data URL (from a picked file) or an http(s) URL. */
  src?: string;
  /** How the image fills the module. Defaults to "contain". */
  fit?: "cover" | "contain";
}

/* The whole panel is the media, no header, no chrome. Hover reveals the
 * burger (change/fit) and the × in the top-right, matching the other modules.
 * Files chosen from disk (images or GIFs) are uploaded to the server and stored
 * under .local/uploads (a host-mounted volume, so they survive redeploys); the
 * config only keeps the small /api/media/file/<id> URL. Pasted URLs are used
 * verbatim. Default fit is "contain" so the whole image shows and adapts to the
 * panel regardless of its dimensions. */

/** Upload a picked file to the server, returning its served URL. Throws with a
 *  human-readable message the caller can surface. */
async function uploadMedia(file: File): Promise<string> {
  const body = new FormData();
  body.append("file", file);
  const res = await fetch("/api/media/upload", { method: "POST", body });
  if (!res.ok) {
    let msg = `upload failed (${res.status})`;
    try {
      const j = (await res.json()) as { error?: string };
      if (j.error) msg = j.error;
    } catch {
      /* keep the status message */
    }
    throw new Error(msg);
  }
  const j = (await res.json()) as { url: string };
  return j.url;
}

export default function MediaModule({ module, onRemove, onUpdateConfig }: ModuleProps) {
  const cfg = module.config as MediaConfig;
  const src = cfg.src;
  const fit = cfg.fit ?? "contain";
  const setSrc = (next: string | undefined) => {
    onUpdateConfig(module.id, { ...cfg, src: next });
  };
  const setFit = (next: "cover" | "contain") => {
    onUpdateConfig(module.id, { ...cfg, fit: next });
  };

  return (
    <div className="panel mod mod-media group h-full w-full cursor-move" data-tone="media">
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          alt=""
          draggable={false}
          className="w-full h-full pointer-events-none select-none"
          style={{ objectFit: fit }}
        />
      ) : (
        <EmptyState onPick={setSrc} />
      )}

      <div className="mod-actions no-drag" onMouseDown={(e) => e.stopPropagation()}>
        <MediaMenu hasMedia={!!src} fit={fit} onFit={setFit} onReplace={setSrc} onClear={() => setSrc(undefined)} />
        <ActionButton title="Remove module" onClick={() => onRemove(module.id)}>
          <X size={15} />
        </ActionButton>
      </div>
    </div>
  );
}

function EmptyState({ onPick }: { onPick: (src: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);

  const onFile = async (f: File | undefined) => {
    if (!f || busy) return;
    setBusy(true);
    try {
      onPick(await uploadMedia(f));
    } catch (err) {
      alert(err instanceof Error ? err.message : "upload failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="no-drag mod-drop"
      onMouseDown={(e) => e.stopPropagation()}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onFile(e.dataTransfer.files?.[0]);
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/logos/media.svg" alt="" width={56} height={56} draggable={false} />
      <h3>{busy ? "Uploading" : "Drop an image or GIF"}</h3>
      <div className="mod-buttons">
        <button type="submit" disabled={busy} onClick={() => fileRef.current?.click()}>
          Choose a file
        </button>
      </div>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => onFile(e.target.files?.[0])} />
      <label className="mod-field">
        Or paste a link and press Enter
        <input
          type="url"
          placeholder="https://"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && url.trim()) onPick(url.trim());
          }}
        />
      </label>
    </div>
  );
}

function MediaMenu({
  hasMedia,
  fit,
  onFit,
  onReplace,
  onClear,
}: {
  hasMedia: boolean;
  fit: "cover" | "contain";
  onFit: (f: "cover" | "contain") => void;
  onReplace: (src: string) => void;
  onClear: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);

  const onFile = async (f: File | undefined, close: () => void) => {
    if (!f) return;
    try {
      onReplace(await uploadMedia(f));
      close();
    } catch (err) {
      alert(err instanceof Error ? err.message : "upload failed");
    }
  };

  return (
    <CardMenu title="Media options">
      {(close) => (
        <>
          <h4>Fit</h4>
          <MenuCheck type="radio" label="Fill, cropping the edges" checked={fit === "cover"} onChange={() => onFit("cover")} />
          <MenuCheck type="radio" label="Show it whole" checked={fit === "contain"} onChange={() => onFit("contain")} />
          <hr />
          <button type="button" onClick={() => fileRef.current?.click()}>
            Replace
          </button>
          {hasMedia && (
            <button
              type="button"
              className="mod-danger"
              onClick={() => {
                onClear();
                close();
              }}
            >
              Clear
            </button>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => onFile(e.target.files?.[0], close)}
          />
        </>
      )}
    </CardMenu>
  );
}

function MediaRailIcon() {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src="/logos/media.svg" alt="Media" width={28} height={28} className="pointer-events-none" draggable={false} />;
}

export const mediaModule: ModuleDescriptor = {
  type: "media",
  label: "Media (image / GIF)",
  defaultTitle: "Media",
  RailIcon: MediaRailIcon,
  Component: MediaModule,
  mobileHidden: true,
};
