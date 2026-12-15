"use client";

import { AmbientBackdrop } from "@/components/AmbientBackdrop";
import { ThemeProvider } from "@/components/ThemeProvider";
import { PcbWorkbench } from "@/components/pcb/PcbWorkbench";

export default function PcbLayoutPage() {
  return (
    <ThemeProvider>
      <div className="isolate relative h-dvh overflow-hidden text-fg">
        <AmbientBackdrop />
        <PcbWorkbench />
      </div>
    </ThemeProvider>
  );
}
