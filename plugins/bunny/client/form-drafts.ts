import { useMutation } from "@tanstack/react-query";
import { useState } from "react";

interface Form<T> {
  values: T;
  pending?: boolean;
  error?: string;
}

// Each submit owns one immutable revision. Edits made while it is in flight
// belong to the next request, even when the user returns to the same target.
export function useFormDraft<T extends object, Result>(
  id: string,
  initial: T,
  send: (values: T) => Promise<Result>,
) {
  const [forms, setForms] = useState(new Map<string, Form<T>>());
  const form = forms.get(id) ?? { values: initial };
  function update(key: string, change: (current: Form<T>) => Form<T> | null) {
    setForms((previous) => {
      const next = new Map(previous);
      const updated = change(previous.get(key) ?? { values: initial });
      if (updated) next.set(key, updated);
      else next.delete(key);
      return next;
    });
  }
  const save = useMutation({
    mutationFn: (request: { key: string; values: T; submit: () => Promise<Result> }) =>
      request.submit(),
    onSuccess(_result, { key, values }) {
      update(key, (current) => (current.values === values ? null : { ...current, pending: false }));
    },
    onError(error, { key }) {
      update(key, (current) => ({
        ...current,
        pending: false,
        error: error.message || "请求失败，请重试。",
      }));
    },
  });
  const fields = Object.keys(initial) as (keyof T)[];
  return {
    modified: Array.from(forms.values()).some(
      (draft) => draft.pending || fields.some((key) => draft.values[key] !== initial[key]),
    ),
    values: form.values,
    pending: !!form.pending,
    error: form.error,
    edit(patch: Partial<T>) {
      update(id, (current) => ({
        ...current,
        values: { ...current.values, ...patch },
        error: undefined,
      }));
    },
    submit(onSuccess?: (value: Result) => void) {
      if (form.pending || !id) return;
      update(id, (current) => ({ ...current, pending: true, error: undefined }));
      save.mutate({ key: id, values: form.values, submit: () => send(form.values) }, { onSuccess });
    },
  };
}
