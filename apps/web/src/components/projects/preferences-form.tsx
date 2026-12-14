"use client";

import { ASPECT_RATIOS } from "@clipping/shared";
import { startTransition, useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updatePreferences, type PreferencesState } from "@/server/account/actions";

export function PreferencesForm(initial: {
  displayName: string;
  defaultAspectRatio: string;
  defaultCaptions: boolean;
}) {
  const [state, action, pending] = useActionState<PreferencesState, FormData>(
    updatePreferences,
    {},
  );
  const [values, setValues] = useState(initial);
  return (
    <form
      onSubmit={(event) => {
        // Not `action={...}`: React's automatic form reset would revert the visible selection.
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        startTransition(() => action(data));
      }}
      className="space-y-4 p-4"
    >
      <div className="space-y-1.5">
        <Label htmlFor="displayName">Display name</Label>
        <Input
          id="displayName"
          name="displayName"
          maxLength={80}
          autoComplete="name"
          value={values.displayName}
          onChange={(e) => setValues({ ...values, displayName: e.target.value })}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="defaultAspectRatio">Aspect ratio for new clips</Label>
        <Select
          id="defaultAspectRatio"
          name="defaultAspectRatio"
          value={values.defaultAspectRatio}
          onChange={(e) => setValues({ ...values, defaultAspectRatio: e.target.value })}
        >
          {ASPECT_RATIOS.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </Select>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="defaultCaptions"
          className="size-4 accent-primary"
          checked={values.defaultCaptions}
          onChange={(e) => setValues({ ...values, defaultCaptions: e.target.checked })}
        />
        Turn captions on for new clips
      </label>
      <Button type="submit" disabled={pending}>
        {pending ? "Saving…" : "Save changes"}
      </Button>
      {!pending && state.error && <Alert variant="destructive">{state.error}</Alert>}
      {!pending && state.saved && <Alert variant="success">Changes saved.</Alert>}
    </form>
  );
}
