import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Link } from "react-router-dom";
import { HomeToolsSection } from "@/components/home/HomeToolsSection";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { useToast } from "@/components/ui/Toast";
import { PrivacyBadge } from "@/components/layout/PrivacyBadge";
import { WorkspaceFilePicker } from "@/components/pdf";
import { isHomeSearchFocusHotkey } from "@/lib/homeSearchHotkey";
import { TOOLS, getTool, type ToolCategory } from "@/lib/tools";
import { useJobsStore } from "@/state/jobsStore";
import { formatRelativeTime, dirname } from "@/lib/formatBytes";
import { openPath } from "@/lib/tauriCommands";
import { toAppError, type RecentJob } from "@/lib/types";

function StatusBadge({ status }: { status: RecentJob["status"] }) {
  if (status === "completed") return <Badge variant="success">Completed</Badge>;
  if (status === "failed") return <Badge variant="danger">Failed</Badge>;
  return <Badge variant="warning">Cancelled</Badge>;
}

/** Compact, full-width recent-activity strip. Renders nothing when empty. */
function RecentJobs() {
  const recentJobs = useJobsStore((s) => s.recentJobs);
  const clearJobs = useJobsStore((s) => s.clearJobs);
  const { toast } = useToast();

  const open = async (path: string) => {
    try {
      await openPath(path);
    } catch (e) {
      toast({ title: "Could not open", description: toAppError(e).message, variant: "error" });
    }
  };

  if (recentJobs.length === 0) return null;

  return (
    <section className="home-recent">
      <div className="spread" style={{ marginBottom: 8 }}>
        <div className="section-label">Recent activity</div>
        <Button variant="ghost" size="sm" onClick={clearJobs}>
          Clear
        </Button>
      </div>
      <div className="recent-grid">
        {recentJobs.slice(0, 6).map((job) => {
          const tool = getTool(job.tool);
          const folder = job.outputPaths[0] ? dirname(job.outputPaths[0]) : "";
          return (
            <Card padded key={job.id} className="recent-card">
              <div className="file-row">
                <div className="file-row__icon" style={{ background: "var(--primary-soft)", color: "var(--primary)" }}>
                  <Icon name={tool.icon} size={18} />
                </div>
                <div className="grow">
                  <div className="file-row__name truncate">{job.label}</div>
                  <div className="file-row__meta">
                    <StatusBadge status={job.status} />
                    <span>· {formatRelativeTime(job.finishedAt)}</span>
                  </div>
                </div>
                {job.outputPaths[0] && (
                  <Button variant="ghost" size="sm" onClick={() => open(job.outputPaths[0])} title="Open file">
                    <Icon name="external" size={16} />
                  </Button>
                )}
                {folder && (
                  <Button variant="ghost" size="sm" onClick={() => open(folder)} title="Open folder">
                    <Icon name="folderOpen" size={16} />
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </div>
    </section>
  );
}

export function HomePage() {
  const navigate = useNavigate();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState<ToolCategory | "All">("All");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isHomeSearchFocusHotkey(event)) return;
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const openTool = (path: string) => navigate(path);

  return (
    <div className="home-page">
      <section className="home-hero">
        <div className="home-hero__copy">
          <div className="home-hero__logo">OP</div>
          <div>
            <h1>OffPDF</h1>
            <p className="home-hero__tagline">
              Work with PDFs, privately — your files never leave your computer.
            </p>
          </div>
        </div>
        <div className="home-hero__badges">
          <PrivacyBadge compact />
          <Badge variant="neutral">{TOOLS.length} tools</Badge>
          <Badge variant="neutral">Offline</Badge>
        </div>
      </section>

      <div className="home-launch">
        <section className="home-intake" aria-label="Add files">
          <WorkspaceFilePicker selectable={false} />
        </section>
        <Link className="canvas-entry" to={getTool("editPdf").path} aria-label="Edit PDF in PDF Canvas">
          <div>
            <h2>PDF Canvas</h2>
            <p>Edit text, move images and arrange layers on the page.</p>
            <span className="btn btn--primary btn--sm">Edit PDF <Icon name="chevronRight" size={14} /></span>
          </div>
          <svg className="canvas-entry__sheet" viewBox="0 0 164 150" aria-hidden="true">
            <g transform="rotate(8 90 85)">
              <rect x="30" y="14" width="116" height="163" rx="3" fill="#fff" stroke="#cfdbed" />
              <text x="43" y="55" fontFamily="Georgia,serif" fontWeight="bold" fontSize="36" fill="#163565">Aa</text>
              <path d="M99 33h31m-31 8h22m-22 8h27M45 134h84m-84 7h67m-67 7h78" stroke="#bdcbe0" strokeWidth="3" />
              <circle cx="103" cy="95" r="29" fill="#ffbc65" />
              <path d="M42 118l38-44 39 44z" fill="#245ce0" />
              <circle cx="58" cy="95" r="20" fill="#39c5ad" />
            </g>
            <g stroke="#245ce0" fill="white">
              <rect x="25" y="65" width="102" height="60" fill="none" />
              {[25,127].flatMap(x => [65,125].map(y =>
                <rect key={x + ":" + y} x={x-3} y={y-3} width="6" height="6" />))}
            </g>
            <path d="M109 106l10 26 5-11 11-4z" fill="#132b52" stroke="white" strokeWidth="2" />
          </svg>
        </Link>
      </div>

      <HomeToolsSection
        query={query}
        onQueryChange={setQuery}
        category={activeFilter}
        onCategory={setActiveFilter}
        onOpen={openTool}
        inputRef={searchInputRef}
      />

      <RecentJobs />
    </div>
  );
}
