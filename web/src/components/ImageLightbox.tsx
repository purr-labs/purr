import { useEffect, useState, type ReactNode } from "react";
import { TriangleAlert, X } from "lucide-react";
import { cx } from "../lib/cx.ts";
import { closeLightbox, useUi } from "../store.ts";
import { Segmented, type SegmentedOption } from "../ui/Segmented/Segmented.tsx";
import { Spinner } from "./Spinner.tsx";
import styles from "./ImageLightbox.module.css";

const ZOOM_OPTIONS: ReadonlyArray<SegmentedOption<"fit" | "actual">> = [
  { value: "fit", label: "Fit" },
  { value: "actual", label: "100%" },
];

export const ImageLightbox = (): ReactNode => {
  const image = useUi((state) => state.lightboxImage);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);

  // Close on Escape key
  useEffect(() => {
    if (!image) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeLightbox();
      }
    };
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [image]);

  if (!image) return null;

  const displayName = image.title || image.alt || image.url.split("/").pop() || "Image";

  return (
    <div
      className={styles["backdrop"]}
      role="dialog"
      aria-modal="true"
      aria-label={`Enlarged image: ${displayName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeLightbox();
      }}
    >
      <div className={styles["header"]}>
        <div className={styles["title-wrap"]}>
          <span className={styles["title"]} title={displayName}>
            {displayName}
          </span>
          {dims && (
            <span className={styles["dims"]}>
              {dims.width} × {dims.height}px
            </span>
          )}
        </div>
        <div className={styles["actions"]}>
          {loaded && !error && (
            <Segmented<"fit" | "actual">
              value={zoom}
              onValueChange={setZoom}
              options={ZOOM_OPTIONS}
              size="mini"
              aria-label="Zoom mode"
            />
          )}
          <a
            href={image.url}
            target="_blank"
            rel="noreferrer"
            className="btn btn-ghost btn-sm"
            aria-label="Open original image in new tab"
          >
            Open external
          </a>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={closeLightbox}
            aria-label="Close image viewer"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div
        className={styles["viewport"]}
        onClick={(e) => {
          if (e.target === e.currentTarget) closeLightbox();
        }}
      >
        {!loaded && !error && (
          <div className={styles["loading"]}>
            <Spinner size="lg" />
            <span>Loading image…</span>
          </div>
        )}

        {error && (
          <div className={styles["error"]}>
            <span>
              <TriangleAlert size={14} className="inline-icon mark-icon" aria-hidden="true" />
              Failed to load image
            </span>
          </div>
        )}

        <div
          className={zoom === "fit" ? styles["image-container"] : styles["image-container-actual"]}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeLightbox();
          }}
        >
          <img
            src={image.url}
            alt={image.alt ?? ""}
            title={zoom === "fit" ? "Click to zoom to 100%" : "Click to fit to window"}
            className={cx(styles["image"], zoom === "fit" ? styles["fit"] : styles["actual"])}
            style={{
              display: error ? "none" : "block",
              opacity: loaded ? 1 : 0,
            }}
            onClick={() => setZoom((z) => (z === "fit" ? "actual" : "fit"))}
            onLoad={(e) => {
              setLoaded(true);
              setDims({
                width: e.currentTarget.naturalWidth,
                height: e.currentTarget.naturalHeight,
              });
            }}
            onError={() => setError(true)}
          />
        </div>
      </div>
    </div>
  );
};
