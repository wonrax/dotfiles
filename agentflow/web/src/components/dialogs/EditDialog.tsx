import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, phoneDialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export interface EditSpec {
  title: string;
  hint?: string;
  value: string;
  mono?: boolean;
  /** a number field with this label instead of a text area */
  number?: string;
  interruptible?: boolean;
  save: (value: string, interrupt: boolean) => Promise<void>;
}

/**
 * One dialog for the edits the API takes: the task text, the graph, the child
 * graphs, the ceiling. A refusal shows inside the dialog rather than closing it.
 */
export function EditDialog({ spec, onClose }: { spec: EditSpec | null; onClose: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setValue(spec?.value ?? "");
    setError("");
  }, [spec]);
  const save = async (interrupt: boolean) => {
    if (!spec) return;
    setBusy(true);
    try {
      await spec.save(value, interrupt);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!spec} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className={spec?.number ? "sm:max-w-md" : `md:max-w-3xl ${phoneDialog}`}>
        <DialogHeader>
          <DialogTitle>{spec?.title}</DialogTitle>
          {spec?.hint && <DialogDescription>{spec.hint}</DialogDescription>}
        </DialogHeader>
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            save(false);
          }}
        >
          {spec?.number
            ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="editvalue">{spec.number}</Label>
                <Input id="editvalue" type="number" min="0" step="any" value={value} onChange={(e) => setValue(e.target.value)} placeholder="no ceiling" autoFocus />
              </div>
            )
            : (
              <Textarea
                value={value}
                onChange={(e) => setValue(e.target.value)}
                spellCheck={false}
                autoFocus
                className={`max-h-[60vh] min-h-80 max-md:max-h-[55dvh] max-md:min-h-40 ${spec?.mono ? "font-mono text-sm" : "text-sm"}`}
              />
            )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter className="mt-2">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>Save</Button>
            {spec?.interruptible && (
              <Button type="button" variant="destructive" disabled={busy} onClick={() => save(true)}>Save + interrupt</Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
