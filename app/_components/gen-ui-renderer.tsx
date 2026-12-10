"use client";

import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { shadcnComponents } from "@json-render/shadcn";
import { Component, type ErrorInfo, type ReactNode, useMemo } from "react";
import { type GenUiSpec, toJsonRenderSpec, wardCatalog } from "@/app/_lib/gen-ui";
import { cn } from "@/lib/utils";

/** Prebuilt shadcn implementations for exactly the components in `wardCatalog`. */
const { registry } = defineRegistry(wardCatalog, {
  components: {
    Card: shadcnComponents.Card,
    Stack: shadcnComponents.Stack,
    Grid: shadcnComponents.Grid,
    Heading: shadcnComponents.Heading,
    Text: shadcnComponents.Text,
    Badge: shadcnComponents.Badge,
    Alert: shadcnComponents.Alert,
    Table: shadcnComponents.Table,
    Progress: shadcnComponents.Progress,
    Separator: shadcnComponents.Separator,
    Accordion: shadcnComponents.Accordion,
    Tabs: shadcnComponents.Tabs,
  },
});

/**
 * Render a decoded json-render spec. Specs are already validated with Effect `Schema`
 * (`decodeGenUiSpec`); the boundary only guards against a renderer bug taking the page down.
 */
export function GenUiRenderer({
  spec,
  loading = false,
  className,
}: {
  readonly spec: GenUiSpec;
  readonly loading?: boolean;
  readonly className?: string;
}) {
  const renderSpec = useMemo(() => toJsonRenderSpec(spec), [spec]);
  return (
    <div className={cn("gen-ui min-w-0 max-w-full text-foreground [&_[data-slot=card]]:min-w-0 [&_[data-slot=card-content]]:min-w-0", className)} data-gen-ui>
      <GenUiBoundary>
        <JSONUIProvider registry={registry}>
          <Renderer spec={renderSpec} registry={registry} loading={loading} />
        </JSONUIProvider>
      </GenUiBoundary>
    </div>
  );
}

class GenUiBoundary extends Component<{ readonly children: ReactNode }, { readonly error: string | undefined }> {
  override state = { error: undefined as string | undefined };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override componentDidCatch(_error: unknown, _info: ErrorInfo) {}

  override render() {
    if (this.state.error) {
      return (
        <p className="rounded-md border border-crit/30 bg-crit/5 p-2 font-mono text-[12px] text-crit-t">
          Could not render this card: {this.state.error}
        </p>
      );
    }
    return this.props.children;
  }
}
