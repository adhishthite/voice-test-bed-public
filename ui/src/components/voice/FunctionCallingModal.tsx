import React, { useState, useEffect } from "react"
import { X, Plus, Save, Trash2, AlertCircle, Code, FileJson } from "lucide-react"
import { Button } from "@/components/ui/button"

interface FunctionCallingModalProps {
  isOpen: boolean;
  onClose: () => void;
  customTools: any[];
  setCustomTools: React.Dispatch<React.SetStateAction<any[]>>;
}

const TEMPLATES = [
  {
    name: "get_exchange_rate",
    description: "Get the current exchange rate for currencies.",
    parameters: {
      type: "OBJECT",
      properties: {
        currency_from: { type: "STRING" },
        currency_to: { type: "STRING" }
      },
      required: ["currency_from", "currency_to"]
    },
    simulated_response: {
      rate: 1.15
    }
  },
  {
    name: "send_email",
    description: "Sends an email to a user.",
    parameters: {
      type: "OBJECT",
      properties: {
        to_email: { type: "STRING" },
        subject: { type: "STRING" },
        body: { type: "STRING" }
      },
      required: ["to_email", "subject", "body"]
    },
    simulated_response: {
      success: true,
      message: "Email sent successfully"
    }
  },
  {
    name: "retrieve_customer_details",
    description: "Retrieve customer information from CRM by customer ID.",
    parameters: {
      type: "OBJECT",
      properties: {
        customer_id: { type: "STRING" }
      },
      required: ["customer_id"]
    },
    simulated_response: {
      name: "Alice Smith",
      status: "Premium",
      lifetime_value: 5000
    }
  }
];

export function FunctionCallingModal({ isOpen, onClose, customTools, setCustomTools }: FunctionCallingModalProps) {
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [draftJson, setDraftJson] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen && selectedIndex === null && customTools.length > 0) {
      handleSelect(0);
    }
  }, [isOpen]);

  const handleSelect = (index: number) => {
    setSelectedIndex(index);
    setDraftJson(JSON.stringify(customTools[index], null, 2));
    setError(null);
  };

  const handleAddNew = (template: any) => {
    const newDraft = JSON.stringify(template, null, 2);
    setDraftJson(newDraft);
    setSelectedIndex(null); // Deselect to signify "new"
    setError(null);
  };

  const handleSave = () => {
    try {
      const parsed = JSON.parse(draftJson);
      if (!parsed.name || typeof parsed.name !== "string") {
        throw new Error("Function must have a valid 'name' string.");
      }
      
      const updatedTools = [...customTools];
      if (selectedIndex !== null) {
        // Update existing
        updatedTools[selectedIndex] = parsed;
      } else {
        // Add new
        updatedTools.push(parsed);
        setSelectedIndex(updatedTools.length - 1);
      }
      setCustomTools(updatedTools);
      setError(null);
    } catch (err: any) {
      setError(err.message || "Invalid JSON syntax.");
    }
  };

  const handleDelete = (index: number) => {
    const updated = customTools.filter((_, i) => i !== index);
    setCustomTools(updated);
    if (selectedIndex === index) {
      setSelectedIndex(null);
      setDraftJson("");
    } else if (selectedIndex !== null && selectedIndex > index) {
      setSelectedIndex(selectedIndex - 1);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/80 backdrop-blur-sm transition-all duration-300">
      {/* Modal Container */}
      <div className="flex h-[80vh] w-[90vw] max-w-5xl flex-col overflow-hidden rounded-xl border border-signal/20 bg-card/60 shadow-[0_0_40px_-10px_rgba(var(--signal),0.1)] backdrop-blur-md">
        
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border/50 bg-background/40 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="grid size-8 place-items-center rounded bg-signal/10 border border-signal/20">
              <Code className="size-4 text-signal" />
            </div>
            <div>
              <h2 className="text-lg font-semibold tracking-tight text-foreground/90">Function Calling Sandbox</h2>
              <p className="text-xs text-muted-foreground">Declare custom tools and mock their simulated responses in JSON.</p>
            </div>
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} className="rounded-full hover:bg-background/80">
            <X className="size-5" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex flex-1 overflow-hidden">
          {/* Sidebar */}
          <div className="w-64 flex-shrink-0 border-r border-border/50 bg-background/20 overflow-y-auto p-4 flex flex-col gap-6">
            
            {/* Custom Tools List */}
            <div>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground/80">Your Tools</h3>
              {customTools.length === 0 ? (
                <div className="rounded border border-dashed border-border/50 p-4 text-center text-xs text-muted-foreground">
                  No custom tools yet.
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {customTools.map((tool, idx) => (
                    <div 
                      key={idx}
                      className={`group flex items-center justify-between rounded-md border px-3 py-2 transition-colors cursor-pointer ${
                        selectedIndex === idx 
                          ? "border-signal/50 bg-signal/10" 
                          : "border-border/40 hover:border-border/80 hover:bg-background/40"
                      }`}
                      onClick={() => handleSelect(idx)}
                    >
                      <div className="flex items-center gap-2 overflow-hidden">
                        <FileJson className={`size-3.5 flex-shrink-0 ${selectedIndex === idx ? "text-signal" : "text-muted-foreground"}`} />
                        <span className={`truncate text-sm font-mono ${selectedIndex === idx ? "text-signal" : "text-foreground/80"}`}>
                          {tool.name || "unnamed"}
                        </span>
                      </div>
                      <button 
                        onClick={(e) => { e.stopPropagation(); handleDelete(idx); }}
                        className="opacity-0 transition-opacity group-hover:opacity-100 p-1 text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Templates */}
            <div>
              <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground/80">Add Template</h3>
              <div className="flex flex-col gap-2">
                {TEMPLATES.map((tmpl) => (
                  <button
                    key={tmpl.name}
                    onClick={() => handleAddNew(tmpl)}
                    className="flex items-start gap-2 rounded-md border border-border/40 bg-background/20 p-3 text-left transition-colors hover:border-signal/30 hover:bg-background/40"
                  >
                    <Plus className="size-3.5 mt-0.5 text-muted-foreground" />
                    <div>
                      <div className="text-xs font-mono text-foreground/80">{tmpl.name}</div>
                      <div className="mt-1 text-[10px] leading-tight text-muted-foreground line-clamp-2">{tmpl.description}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>

          </div>

          {/* Editor Area */}
          <div className="flex flex-1 flex-col bg-background/10">
            <div className="flex flex-none items-center justify-between border-b border-border/50 px-6 py-3">
              <span className="text-sm font-medium text-foreground/80">
                {selectedIndex !== null ? `Editing: ${customTools[selectedIndex]?.name || "Tool"}` : "New Draft"}
              </span>
              <Button onClick={handleSave} size="sm" className="h-8 gap-1.5 bg-signal text-primary-foreground hover:bg-signal/90 hover:brightness-110">
                <Save className="size-3.5" /> Save Changes
              </Button>
            </div>
            
            <div className="relative flex-1 p-4">
              <textarea
                value={draftJson}
                onChange={(e) => setDraftJson(e.target.value)}
                spellCheck={false}
                className="h-full w-full resize-none rounded-lg border border-border/50 bg-card/40 p-4 font-mono text-sm leading-relaxed text-foreground/90 focus:border-signal/50 focus:outline-none focus:ring-1 focus:ring-signal/30"
                placeholder={'{\n  "name": "tool_name",\n  "description": "..."\n}'}
              />
              
              {error && (
                <div className="absolute bottom-6 left-6 right-6 flex items-center gap-2 rounded-md border border-destructive/50 bg-destructive/10 px-4 py-2.5 text-sm text-destructive shadow-sm backdrop-blur-md">
                  <AlertCircle className="size-4" />
                  <span className="font-mono">{error}</span>
                </div>
              )}
            </div>
          </div>
        </div>

      </div>
    </div>
  )
}
