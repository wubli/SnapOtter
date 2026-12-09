import { Info } from "lucide-react";
import { useTranslation } from "@/contexts/i18n-context";
import { cn } from "@/lib/utils";

export function AiProviderNotice({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="ai-provider-notice"
      className={cn(
        "flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300",
        className,
      )}
    >
      <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
      <span>{t.toolSettings.ocr.providerDataNotice}</span>
    </div>
  );
}
