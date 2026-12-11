"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

export function ExecutionRecordEnvironmentCell({
  addresses,
  sequenceNumber,
  onOpen,
}: {
  addresses: readonly string[];
  sequenceNumber: number;
  onOpen: () => void;
}) {
  const text = addresses.join(", ");
  const previewRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);

  useLayoutEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    const measure = () => setTruncated(preview.scrollWidth > preview.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(preview);
    measure();
    return () => observer.disconnect();
  }, [text, truncated]);

  if (!text)
    return (
      <span className="text-muted-foreground" title="未记录执行环境 IP">
        —
      </span>
    );

  const preview = (
    <span ref={previewRef} className="block w-full min-w-0 truncate text-left font-mono text-xs">
      {text}
    </span>
  );
  return (
    <div className="flex h-8 min-w-0 items-center">
      {truncated ? (
        <Button
          aria-haspopup="dialog"
          aria-label={`查看批次 #${sequenceNumber} 的执行环境 IP（${addresses.length} 个）`}
          className="!h-8 w-full min-w-0 !border-0 !p-0 !text-primary-text hover:underline!"
          type="button"
          variant="link"
          onClick={onOpen}
        >
          {preview}
        </Button>
      ) : (
        preview
      )}
    </div>
  );
}
