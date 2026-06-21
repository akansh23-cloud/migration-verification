// App.jsx — routes. Seven screens mirror the product flow:
// Projects → Project detail → Create table pair → Runs → Run detail →
// Findings → Evidence report viewer. When the API runs with auth ON, an
// unauthenticated visitor sees the sign-in screen instead.
import React from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import Layout from './components/Layout.jsx';
import Projects from './pages/Projects.jsx';
import ProjectDetail from './pages/ProjectDetail.jsx';
import CreateTablePair from './pages/CreateTablePair.jsx';
import Runs from './pages/Runs.jsx';
import RunDetail from './pages/RunDetail.jsx';
import Findings from './pages/Findings.jsx';
import ReportViewer from './pages/ReportViewer.jsx';
import AuditorPortal from './pages/AuditorPortal.jsx';
import Connections from './pages/Connections.jsx';
import Login from './pages/Login.jsx';
import { useSession } from './SessionContext.jsx';
import { Spinner, ErrorBox } from './components/ui.jsx';

export default function App() {
  const session = useSession();

  if (session.phase === 'loading') {
    return <div className="grid min-h-screen place-items-center"><Spinner label="Starting…" /></div>;
  }
  if (session.phase === 'error') {
    return <div className="mx-auto max-w-lg px-5 py-10"><ErrorBox error={session.error} /></div>;
  }
  // Auth on, but not signed in -> sign-in screen (no console chrome).
  if (session.authEnabled && !session.authenticated) {
    return <Login />;
  }

  return (
    <Layout>
      <Routes>
        <Route path="/" element={<Navigate to="/projects" replace />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/:projectId" element={<ProjectDetail />} />
        <Route path="/projects/:projectId/table-pairs/new" element={<CreateTablePair />} />
        <Route path="/projects/:projectId/runs" element={<Runs />} />
        <Route path="/runs/:runId" element={<RunDetail />} />
        <Route path="/runs/:runId/findings" element={<Findings />} />
        <Route path="/runs/:runId/report" element={<ReportViewer />} />
        <Route path="/auditor" element={<AuditorPortal />} />
        <Route path="/auditor/:runId" element={<AuditorPortal />} />
        <Route path="/connections" element={<Connections />} />
        <Route path="*" element={<Navigate to="/projects" replace />} />
      </Routes>
    </Layout>
  );
}
