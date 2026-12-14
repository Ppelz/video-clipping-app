import { UPLOAD_EXTENSIONS } from "@clipping/shared";
import type { Metadata } from "next";
import { PageHeader } from "@/components/layout/page-header";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { ImportForm } from "@/components/upload/import-form";
import { UploadForm } from "@/components/upload/upload-form";
import { formatBytes } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { maxUploadBytes } from "@/server/projects/service";

export const metadata: Metadata = { title: "New project" };

export default async function NewProjectPage() {
  await requireUser();
  const maxBytes = maxUploadBytes();
  return (
    <>
      <PageHeader title="New project" description="Start with one long video." />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          <UploadForm maxBytes={maxBytes} />
          <p className="text-xs text-muted-foreground">
            {UPLOAD_EXTENSIONS.map((e) => e.toUpperCase()).join(", ")}, up to{" "}
            {formatBytes(maxBytes)}. MP4 with H.264 previews in every browser; some MKV and MOV
            files won&apos;t preview. Keep this tab open until the upload finishes.
          </p>
        </div>
        <Panel className="self-start">
          <PanelHeader title="Import from a link" />
          <ImportForm />
        </Panel>
      </div>
    </>
  );
}
