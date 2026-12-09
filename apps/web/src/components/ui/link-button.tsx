"use client";

import { Button, Tooltip } from "antd";
import { useRouter } from "next/navigation";
import type { ComponentProps } from "react";
import { useClientReadiness } from "./use-client-readiness";
import { inheritWorkspaceHref } from "@/lib/workspace-location";
import { useWorkspaceScope } from "../workspace-navigation";

type LinkButtonProps = Omit<ComponentProps<typeof Button>, "href" | "type" | "variant"> & {
  href: string;
  variant?: "default" | "primary";
  prefetch?: boolean | null;
  replace?: boolean;
  scroll?: boolean;
};

/** Ant Design anchor button with the same client navigation and modifier keys as Next Link. */
export function LinkButton({
  href: destination,
  variant = "default",
  prefetch,
  replace = false,
  scroll = true,
  onClick,
  onMouseEnter,
  title,
  disabled,
  ...props
}: LinkButtonProps) {
  const router = useRouter();
  const href = inheritWorkspaceHref(destination, useWorkspaceScope());
  const clientReady = useClientReadiness();
  const internal = href.startsWith("/") && !href.startsWith("//") && !href.startsWith("/api/");
  const control = (
    <Button
      {...props}
      disabled={disabled || !clientReady}
      href={href}
      type={variant}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        if (internal && prefetch !== false) router.prefetch(href);
      }}
      onClick={(event) => {
        if (disabled || !clientReady) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
        if (
          event.defaultPrevented ||
          !internal ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey ||
          (props.target && props.target !== "_self") ||
          props.download
        )
          return;
        event.preventDefault();
        if (replace) router.replace(href, { scroll });
        else router.push(href, { scroll });
      }}
    />
  );
  return title ? (
    <Tooltip title={title} trigger={["hover", "focus"]}>
      {control}
    </Tooltip>
  ) : (
    control
  );
}
