import { defineConfig, defineRecipe } from "@pandacss/dev";

export const buttonRecipe = defineRecipe({
  className: "ui-btn",
  // `IconButton` too: its own variant props (`shape="pill"`) are extracted only if Panda tracks it.
  jsx: ["Button", "IconButton"],
  description: "Sealed Purr button primitive",
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    whiteSpace: "nowrap",
    font: "[inherit]",
    paddingBlock: "2.5",
    paddingInline: "5",
    borderRadius: "control",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border",
    background: "bg.sunken",
    color: "text",
    cursor: "pointer",
    height: "auto",
    "&:hover": {
      borderColor: "text.muted",
    },
    "&[hidden]": {
      display: "none",
    },
    // `aria-disabled` alongside every `:disabled`: a control that must keep focus while inert
    // (a stepper at its end) looks and hovers exactly like a disabled one.
    '&:disabled:not([aria-busy="true"]), &[aria-disabled="true"]:not([aria-busy="true"])': {
      opacity: "[0.55]",
      cursor: "default",
    },
    '&[aria-busy="true"], &:disabled[aria-busy="true"], &[aria-disabled="true"][aria-busy="true"]':
      {
        opacity: "[1]",
        cursor: "default",
      },
    '&:disabled:hover, &[aria-disabled="true"]:hover': {
      borderColor: "border",
    },
  },
  variants: {
    variant: {
      default: {},
      primary: {
        background: "primary",
        borderColor: "transparent",
        color: "primary.fg",
        fontWeight: "semibold",
        boxShadow: "tbPrimary",
        '&:hover:not(:disabled):not([aria-disabled="true"])': {
          background: "primary.hover",
          borderColor: "transparent",
        },
        '&:disabled:hover, &[aria-disabled="true"]:hover': {
          borderColor: "transparent",
        },
      },
      verdict: {
        background: "green",
        borderColor: "transparent",
        color: "green.fg",
        fontWeight: "semibold",
        boxShadow: "tbPrimary",
        '&:hover:not(:disabled):not([aria-disabled="true"])': {
          background: "verdict.hover",
          borderColor: "transparent",
        },
        '&:disabled:hover, &[aria-disabled="true"]:hover': {
          borderColor: "transparent",
        },
      },
      ghost: {
        background: "transparent",
        borderColor: "transparent",
        color: "text.muted",
        '&:hover:not(:disabled):not([aria-disabled="true"])': {
          background: "control.bg",
          color: "text",
          borderColor: "transparent",
        },
        '&:disabled:hover, &[aria-disabled="true"]:hover': {
          borderColor: "transparent",
        },
      },
      quiet: {
        background: "transparent",
        borderColor: "transparent",
        color: "text.muted",
        '&:hover:not(:disabled):not([aria-disabled="true"])': {
          color: "text",
          borderColor: "transparent",
        },
        '&:disabled:hover, &[aria-disabled="true"]:hover': {
          borderColor: "transparent",
        },
      },
      danger: {
        background: "transparent",
        borderColor: "red",
        color: "red",
        fontWeight: "semibold",
        "&:hover, &:focus-visible": {
          background: "red",
          borderColor: "red",
          color: "red.fg",
        },
        // Focus-visible too: an aria-disabled button can take focus, a disabled one can't.
        '&:disabled:not([aria-busy="true"]), &:disabled:not([aria-busy="true"]):hover, &[aria-disabled="true"]:not([aria-busy="true"]), &[aria-disabled="true"]:not([aria-busy="true"]):hover, &[aria-disabled="true"]:not([aria-busy="true"]):focus-visible':
          {
            background: "transparent",
            borderColor: "red",
            color: "red",
            opacity: "[0.55]",
            cursor: "default",
          },
        '&[aria-busy="true"], &:disabled[aria-busy="true"], &[aria-disabled="true"][aria-busy="true"]':
          {
            opacity: "[1]",
            cursor: "default",
          },
      },
    },
    size: {
      xs: {
        flex: "none",
        width: "iconXs",
        height: "iconXs",
        paddingBlock: "0",
        paddingInline: "0",
      },
      sm: {
        height: "controlSm",
        paddingBlock: "0",
        paddingInline: "4",
        fontSize: "caption",
        lineHeight: "[22px]",
        borderRadius: "sm",
      },
      md: {},
    },
    shape: {
      default: {},
      pill: {
        borderRadius: "full",
      },
      // A split button: the action (`joinStart`) and its caret (`joinEnd`) side by side, sharing
      // one edge; the caret's own left border is the seam between them.
      joinStart: {
        borderTopRightRadius: "none",
        borderBottomRightRadius: "none",
      },
      joinEnd: {
        borderTopLeftRadius: "none",
        borderBottomLeftRadius: "none",
        borderLeftWidth: "0",
        paddingInline: "3",
      },
    },
    icon: {
      true: {
        flex: "none",
        paddingBlock: "2.5",
        paddingInline: "4",
      },
      false: {},
    },
  },
  compoundVariants: [
    {
      // A filled action carries no border, so its caret draws the seam in its own ink.
      variant: "primary",
      shape: "joinEnd",
      css: {
        borderLeftWidth: "1px",
        borderLeftColor: "[color-mix(in srgb, {colors.primary.fg} 22%, transparent)]",
        '&:hover:not(:disabled):not([aria-disabled="true"])': {
          borderLeftColor: "[color-mix(in srgb, {colors.primary.fg} 22%, transparent)]",
        },
      },
    },
    {
      size: "sm",
      icon: true,
      css: {
        paddingBlock: "0",
        paddingInline: "3",
      },
    },
    {
      // xs is the fixed iconXs square: `icon_true`'s padding would otherwise override xs's 0.
      size: "xs",
      icon: true,
      css: {
        paddingBlock: "0",
        paddingInline: "0",
      },
    },
  ],
  defaultVariants: {
    variant: "default",
    size: "md",
    shape: "default",
    icon: false,
  },
});

export default defineConfig({
  presets: ["@pandacss/preset-base"],
  preflight: false,
  polyfill: false,
  cssVarRoot: ":where(:root, :host, [data-theme], [data-theme-family], [data-color-vision])",
  strictTokens: true,
  strictPropertyValues: true,
  jsxFramework: "react",
  jsxStyleProps: "minimal",
  include: ["./web/src/**/*.{ts,tsx}"],
  exclude: [],
  outdir: "web/styled-system",
  importMap: "styled-system",
  theme: {
    tokens: {
      colors: {
        transparent: { value: "transparent" },
        current: { value: "currentColor" },
        bg: {
          DEFAULT: { value: "var(--bg)" },
          sunken: { value: "var(--bg-sunken)" },
          raised: { value: "var(--bg-raised)" },
        },
        chrome: { value: "var(--chrome)" },
        border: {
          DEFAULT: { value: "var(--border)" },
          muted: { value: "var(--border-muted)" },
        },
        hairline: {
          DEFAULT: { value: "var(--hairline)" },
          soft: { value: "var(--hairline-soft)" },
        },
        text: {
          DEFAULT: { value: "var(--text)" },
          muted: { value: "var(--text-muted)" },
          quiet: { value: "var(--text-quiet)" },
        },
        stack: {
          edge: { value: "color-mix(in srgb, var(--purple) 35%, var(--border-muted))" },
          tint: { value: "color-mix(in srgb, var(--purple) 5%, transparent)" },
        },
        accent: {
          DEFAULT: { value: "var(--accent)" },
          fg: { value: "var(--accent-fg)" },
        },
        primary: {
          DEFAULT: { value: "var(--primary)" },
          fg: { value: "var(--primary-fg)" },
          hover: { value: "var(--primary-hover-bg)" },
        },
        verdict: {
          hover: { value: "var(--verdict-hover-bg)" },
        },
        green: {
          DEFAULT: { value: "var(--green)" },
          fg: { value: "var(--green-fg)" },
        },
        red: {
          DEFAULT: { value: "var(--red)" },
          fg: { value: "var(--red-fg)" },
        },
        yellow: { value: "var(--yellow)" },
        purple: { value: "var(--purple)" },
        control: {
          bg: { value: "var(--control-bg)" },
          hover: { value: "var(--control-hover)" },
          raised: { value: "var(--control-raised)" },
        },
        selection: {
          quiet: { value: "var(--selection-quiet)" },
          line: { value: "var(--line-selection)" },
        },
        add: {
          bg: { value: "var(--add-bg)" },
          gutter: { value: "var(--add-gutter)" },
          emph: { value: "var(--add-emph)" },
        },
        del: {
          bg: { value: "var(--del-bg)" },
          gutter: { value: "var(--del-gutter)" },
          emph: { value: "var(--del-emph)" },
        },
        find: {
          match: { value: "var(--find-match-bg)" },
          current: { value: "var(--find-current-bg)" },
          matchTint: { value: "var(--find-match-tint)" },
        },
        occurrence: { value: "var(--occurrence-bg)" },
        backdrop: { value: "var(--backdrop)" },
        frameCanvas: {
          light: { value: "var(--frame-canvas-light)" },
          dark: { value: "var(--frame-canvas-dark)" },
        },
        pillBg: { value: "var(--pill-bg)" },
        commentPin: {
          bg: { value: "var(--comment-pin-bg)" },
          fg: { value: "var(--comment-pin-fg)" },
        },
        blame: {
          0: { value: "var(--blame-0)" },
          1: { value: "var(--blame-1)" },
          2: { value: "var(--blame-2)" },
          3: { value: "var(--blame-3)" },
          4: { value: "var(--blame-4)" },
        },
        hl: {
          keyword: { value: "var(--hl-keyword)" },
          fn: { value: "var(--hl-fn)" },
          type: { value: "var(--hl-type)" },
          attr: { value: "var(--hl-attr)" },
          string: { value: "var(--hl-string)" },
          builtin: { value: "var(--hl-builtin)" },
          comment: { value: "var(--hl-comment)" },
          tag: { value: "var(--hl-tag)" },
        },
        tabGroup: {
          blue: { value: "var(--tab-group-blue)" },
          purple: { value: "var(--tab-group-purple)" },
          teal: { value: "var(--tab-group-teal)" },
          green: { value: "var(--tab-group-green)" },
          amber: { value: "var(--tab-group-amber)" },
          coral: { value: "var(--tab-group-coral)" },
          gray: { value: "var(--tab-group-gray)" },
          pink: { value: "var(--tab-group-pink)" },
        },
      },
      spacing: {
        0: { value: "0px" },
        px: { value: "1px" },
        1: { value: "var(--space-1)" },
        "1.5": { value: "3px" },
        2: { value: "var(--space-2)" },
        "2.5": { value: "5px" },
        3: { value: "var(--space-3)" },
        "3.5": { value: "7px" },
        4: { value: "var(--space-4)" },
        "4.5": { value: "10px" },
        5: { value: "var(--space-5)" },
        "5.5": { value: "14px" },
        6: { value: "var(--space-6)" },
        7: { value: "20px" },
        8: { value: "24px" },
        loadingGap: { value: "var(--loading-gap)" },
        loadingGapTight: { value: "var(--loading-gap-tight)" },
        loadingInset: { value: "var(--loading-inset)" },
        chipClusterGap: { value: "var(--chip-cluster-gap)" },
        chipClusterOffset: { value: "var(--chip-cluster-offset)" },
        fileSectionHeadH: { value: "var(--file-section-head-h)" },
        toolbarStart: { value: "var(--toolbar-pad-start)" },
        toolbarEnd: { value: "var(--toolbar-pad-end)" },
      },
      sizes: {
        auto: { value: "auto" },
        full: { value: "100%" },
        iconXs: { value: "22px" },
        controlSm: { value: "24px" },
        controlMd: { value: "28px" },
        browseRowH: { value: "34px" },
        skeletonRowH: { value: "var(--skeleton-row-height)" },
        imagePlaceholderH: { value: "var(--image-placeholder-h)" },
        toolbarH: { value: "var(--toolbar-h)" },
        fileSectionHeadH: { value: "var(--file-section-head-h)" },
        renderedRawToolbarH: { value: "var(--rendered-raw-toolbar-h)" },
        fileSectionToolbarTop: { value: "var(--file-section-toolbar-top)" },
        hunkHeadH: { value: "var(--hunk-head-h)" },
        hunkProgressW: { value: "var(--hunk-progress-width)" },
      },
      borders: {
        none: { value: "none" },
      },
      borderWidths: {
        0: { value: "0px" },
        "1px": { value: "1px" },
        "2px": { value: "2px" },
      },
      radii: {
        none: { value: "0px" },
        "2xs": { value: "2px" },
        xs: { value: "3px" },
        smAlt: { value: "4px" },
        sm: { value: "var(--r-sm)" },
        control: { value: "var(--r-control)" },
        md: { value: "var(--r-md)" },
        card: { value: "var(--r-card)" },
        lg: { value: "var(--r-lg)" },
        full: { value: "9999px" },
      },
      fonts: {
        sans: { value: "var(--font)" },
        mono: { value: "var(--mono)" },
      },
      fontSizes: {
        "2xs": { value: "9px" },
        xs: { value: "10px" },
        small: { value: "var(--fs-small)" },
        caption: { value: "var(--fs-caption)" },
        code: { value: "var(--fs-code)" },
        body: { value: "var(--fs-body)" },
        title: { value: "14px" },
        heading: { value: "16px" },
      },
      fontWeights: {
        normal: { value: "400" },
        medium: { value: "var(--w-medium)" },
        semibold: { value: "var(--w-semibold)" },
      },
      shadows: {
        none: { value: "none" },
        card: { value: "var(--shadow-card)" },
        pop: { value: "var(--shadow-pop)" },
        commentCard: { value: "0 0 0 0.5px var(--hairline), 0 1px 3px rgba(0, 0, 0, 0.06)" },
        accentRing: { value: "0 0 0 1px var(--accent)" },
        tbPrimary: { value: "var(--shadow-tb-primary)" },
        segActive: { value: "var(--shadow-seg-active)" },
      },
      zIndex: {
        local: { value: "1" },
        canvasCard: { value: "3" },
        sectionHead: { value: "6" },
        raised: { value: "var(--z-raised)" },
        sticky: { value: "var(--z-sticky)" },
        tooltip: { value: "var(--z-tooltip)" },
        overlay: { value: "var(--z-overlay)" },
        backdrop: { value: "var(--z-backdrop)" },
        sheet: { value: "var(--z-sheet)" },
        popoverLayer: { value: "var(--z-popover-layer)" },
        toast: { value: "var(--z-toast)" },
        hovercard: { value: "var(--z-hovercard)" },
      },
    },
    recipes: {
      button: buttonRecipe,
    },
    keyframes: {
      spinnerSpin: {
        to: { transform: "rotate(360deg)" },
      },
      spinnerPulse: {
        "0%, 100%": { opacity: "0.3" },
        "50%": { opacity: "1" },
      },
      skeletonPulse: {
        from: { opacity: "0.4" },
        to: { opacity: "0.9" },
      },
      krakenAppear: {
        from: { opacity: "0" },
        to: { opacity: "1" },
      },
      krakenStrip: {
        to: { transform: "translateX(-100%)" },
      },
    },
  },
});
