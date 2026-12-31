import { useState, type ReactNode } from "react";
import {
  CaseSensitive,
  Check,
  ChevronDown,
  Code,
  Eye,
  Search,
  Settings,
  Trash2,
  X,
} from "lucide-react";
import { css } from "styled-system/css";
import { ButtonProgress } from "../components/Spinner.tsx";
import { shortcutText } from "../lib/shortcuts.ts";
import {
  Badge,
  Box,
  Button,
  Chip,
  ChipButton,
  EmptyState,
  Grid,
  HStack,
  IconButton,
  Kbd,
  ListRow,
  PictureButton,
  PictureText,
  Pill,
  Segmented,
  Stack,
  Surface,
  Text,
  TextInput,
  Toggle,
  type ButtonVariant,
  type PictureMarkLook,
} from "./index.ts";

const BUTTON_VARIANTS: ReadonlyArray<ButtonVariant> = [
  "default",
  "primary",
  "verdict",
  "ghost",
  "quiet",
  "danger",
];

const PICTURE_LOOKS: ReadonlyArray<PictureMarkLook> = [
  { shape: "box", text: "takes the lock", notes: ["4 bytes"] },
  { shape: "centered", text: "Checks the length", tone: "bad", when: "before" },
  { shape: "centered", text: "Refuses it", tone: "good", when: "now", isOutside: true },
  { shape: "cell", text: "queue kept" },
  { shape: "chip", text: "asks" },
];

const pageClass = css({
  minHeight: "[100vh]",
  background: "bg",
  color: "text",
  fontFamily: "sans",
  fontSize: "body",
  padding: "6",
});

const narrowClass = css({ display: "flex", width: "[120px]" });
const pairClass = css({ display: "inline-flex" });

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const labelCellClass = css({
  width: "[76px]",
  flex: "none",
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
});

const surfaceBandStyles = {
  bg: css({
    background: "bg",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "card",
    padding: "4",
  }),
  sunken: css({
    background: "bg.sunken",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "card",
    padding: "4",
  }),
  chrome: css({
    background: "chrome",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "card",
    padding: "4",
  }),
};

export function UiGallery(): ReactNode {
  const [seg, setSeg] = useState<"split" | "unified">("split");
  const [toggled, setToggled] = useState(true);

  return (
    <main data-ui-gallery="" aria-label="UI Primitive Gallery" className={pageClass}>
      <Stack gap="5">
        <Surface kind="popover" tone="card">
          <Box css={{ padding: "4" }}>
            <Stack gap="3">
              <div role="heading" aria-level={2} className={sectionTitleClass}>
                Button × Variant × State (md & sm)
              </div>
              {BUTTON_VARIANTS.map((variant) => (
                <HStack key={variant} gap="3">
                  <span className={labelCellClass}>{variant}</span>
                  <Button variant={variant} data-gallery-btn={`${variant}-rest`}>
                    Approve
                  </Button>
                  <Button variant={variant} size="sm" data-gallery-btn={`${variant}-sm`}>
                    Small
                  </Button>
                  <Button variant={variant} disabled data-gallery-btn={`${variant}-disabled`}>
                    Disabled
                  </Button>
                  <Button
                    variant={variant}
                    disabled
                    aria-busy="true"
                    data-gallery-btn={`${variant}-busy`}
                  >
                    <ButtonProgress busy idleLabel="Submit" busyLabel="Submitting…" />
                  </Button>
                  <IconButton
                    variant={variant}
                    aria-label={`${variant} settings`}
                    icon={<Settings size={14} />}
                  />
                  <IconButton
                    variant={variant}
                    size="sm"
                    aria-label={`${variant} close`}
                    icon={<X size={14} />}
                  />
                </HStack>
              ))}
              <HStack gap="3">
                <span className={labelCellClass}>pill / xs</span>
                <IconButton
                  variant="ghost"
                  size="xs"
                  shape="pill"
                  aria-label="Syntax help"
                  icon="?"
                />
                <IconButton variant="ghost" aria-label="Search" icon={<Search size={14} />} />
                <IconButton
                  variant="danger"
                  size="sm"
                  aria-label="Delete"
                  icon={<Trash2 size={14} />}
                />
                <Button variant="default">
                  Merge method <ChevronDown size={12} />
                </Button>
                <Button variant="primary">
                  <Check size={14} /> Mark reviewed <Pill count={12} />
                </Button>
              </HStack>
            </Stack>
          </Box>
        </Surface>

        <Grid columns={3} gap="4">
          <div className={surfaceBandStyles.bg} data-gallery-surface="bg">
            <Stack gap="3">
              <div role="heading" aria-level={3} className={sectionTitleClass}>
                Surface: bg
              </div>
              <HStack gap="2">
                <Button variant="default" size="sm">
                  Default
                </Button>
                <Button variant="primary" size="sm">
                  Primary
                </Button>
                <Button variant="ghost" size="sm">
                  Ghost
                </Button>
              </HStack>
              <HStack gap="2">
                <Chip>scope:head</Chip>
                <Chip tone="tint" mono onRemove={() => {}}>
                  path:web/
                </Chip>
                <Kbd>{shortcutText("global.finder")}</Kbd>
                <Kbd variant="subtle">{shortcutText("editor.submit")}</Kbd>
              </HStack>
              <div className={narrowClass}>
                <Chip truncate>a-chip-whose-text-is-clipped-when-it-has-no-room</Chip>
              </div>
              <HStack gap="2">
                <ChipButton data-gallery-chip="interactive-rest">octocat</ChipButton>
                <ChipButton data-popup-open="" data-gallery-chip="interactive-open">
                  octocat (open)
                </ChipButton>
                <ChipButton disabled data-gallery-chip="interactive-disabled">
                  disabled
                </ChipButton>
              </HStack>
            </Stack>
          </div>

          <div className={surfaceBandStyles.sunken} data-gallery-surface="sunken">
            <Stack gap="3">
              <div role="heading" aria-level={3} className={sectionTitleClass}>
                Surface: bg-sunken
              </div>
              <HStack gap="2">
                <Toggle pressed={toggled} onPressedChange={setToggled}>
                  Whitespace
                </Toggle>
                <Toggle pressed={toggled} tone="tint" onPressedChange={setToggled}>
                  Folder view
                </Toggle>
              </HStack>
              <HStack gap="2">
                <Toggle size="sm" pressed={toggled} onPressedChange={setToggled}>
                  Small
                </Toggle>
                <Toggle
                  size="icon"
                  variant="ghost"
                  pressed={toggled}
                  aria-label="Match case"
                  onPressedChange={setToggled}
                >
                  <CaseSensitive size={14} aria-hidden="true" />
                </Toggle>
                <span className={pairClass}>
                  <Toggle size="sm" pressed={toggled} attached="left" onPressedChange={setToggled}>
                    Attached
                  </Toggle>
                  <Toggle size="sm" pressed={false} attached="right">
                    Action
                  </Toggle>
                </span>
                <span className={pairClass}>
                  <Toggle
                    size="sm"
                    pressed={false}
                    variant="ghost"
                    attached="left"
                    onPressedChange={setToggled}
                  >
                    Quiet
                  </Toggle>
                  <Toggle size="sm" pressed={false} attached="right">
                    Load
                  </Toggle>
                </span>
              </HStack>
              <HStack gap="2">
                <Segmented
                  aria-label="Diff view mode"
                  value={seg}
                  onValueChange={setSeg}
                  options={[
                    { value: "split", label: "Split" },
                    { value: "unified", label: "Unified" },
                  ]}
                />
                <Segmented
                  size="mini"
                  aria-label="Mini segmented"
                  value={seg}
                  onValueChange={setSeg}
                  options={[
                    { value: "split", label: "3" },
                    { value: "unified", label: "Full" },
                  ]}
                />
                <Segmented
                  aria-label="Icon segmented"
                  value={seg}
                  onValueChange={setSeg}
                  options={[
                    {
                      value: "split",
                      label: "Source",
                      icon: <Code size={14} aria-hidden="true" />,
                    },
                    {
                      value: "unified",
                      label: "Preview",
                      icon: <Eye size={14} aria-hidden="true" />,
                    },
                  ]}
                />
              </HStack>
            </Stack>
          </div>

          <div className={surfaceBandStyles.chrome} data-gallery-surface="chrome">
            <Stack gap="3">
              <div role="heading" aria-level={3} className={sectionTitleClass}>
                Surface: chrome
              </div>
              <HStack gap="2">
                <Button variant="default" size="sm">
                  Return
                </Button>
                <Button variant="verdict" size="sm">
                  Squash & merge
                </Button>
                <Button variant="danger" size="sm">
                  Close PR
                </Button>
              </HStack>
              <Surface kind="popover" tone="pop">
                <Box css={{ padding: "3" }}>
                  <HStack gap="2" justify="space-between">
                    <span>Nested pop surface</span>
                    <Kbd variant="plain">{shortcutText("pr.changedSymbols")}</Kbd>
                  </HStack>
                </Box>
              </Surface>
            </Stack>
          </div>
        </Grid>

        <Surface kind="popover" tone="card">
          <Box css={{ padding: "4" }}>
            <Grid columns={3} gap="4">
              <Stack gap="2">
                <Text size="caption" weight="semibold" tone="muted">
                  Badges & Typography
                </Text>
                <HStack gap="2">
                  <Badge tone="success">open</Badge>
                  <Badge tone="done">merged</Badge>
                  <Badge tone="danger" variant="outline">
                    changes
                  </Badge>
                  <Badge tone="warning">draft</Badge>
                  <Badge tone="accent" mono>
                    v2.5
                  </Badge>
                </HStack>
                <HStack gap="3">
                  <Text size="body" weight="semibold">
                    Heading
                  </Text>
                  <Text size="caption" tone="muted">
                    Muted caption
                  </Text>
                  <Text size="code" mono tone="accent">
                    a1b2c3d
                  </Text>
                </HStack>
              </Stack>

              <Stack gap="2">
                <Text size="caption" weight="semibold" tone="muted">
                  TextInput & ListRow
                </Text>
                <TextInput size="sm" placeholder="Filter files…" fullWidth noAutocorrect />
                <TextInput
                  size="sm"
                  aria-label="Invalid"
                  aria-invalid
                  defaultValue="{a,b"
                  fullWidth
                  noAutocorrect
                />
                <ListRow as="button" active>
                  <Text size="caption" weight="medium">
                    Active row
                  </Text>
                </ListRow>
                <ListRow as="button" hoverTone="control" compact>
                  <Text size="caption" tone="muted">
                    Compact hover row
                  </Text>
                </ListRow>
              </Stack>

              <EmptyState compact>No matching pull requests</EmptyState>
            </Grid>
          </Box>
        </Surface>

        <Surface kind="popover" tone="card">
          <Box css={{ padding: "4" }}>
            <Stack gap="3">
              <Text size="caption" weight="semibold" tone="muted">
                Picture marks: flat, then by state
              </Text>
              {PICTURE_LOOKS.map((look) => (
                <Grid key={look.shape + look.text} columns={5} gap="4">
                  <PictureText {...look} />
                  {(["none", "here", "inFile", "done"] as const).map((state) => (
                    <PictureButton
                      key={state}
                      {...look}
                      state={state}
                      aria-label={`${look.text}, ${state}`}
                    />
                  ))}
                </Grid>
              ))}
            </Stack>
          </Box>
        </Surface>
      </Stack>
    </main>
  );
}
