import { BrowserRouter, Route, Routes } from 'react-router-dom';

import { AuthProvider, useAuth } from './auth';
import {
  ChannelPage,
  DevicesPage,
  LoginPage,
  ProjectPage,
  ProjectsPage,
  UpdateDetailPage,
} from './pages';

function Gate() {
  const { token } = useAuth();
  if (!token) return <LoginPage />;
  return (
    <Routes>
      <Route path="/" element={<ProjectsPage />} />
      <Route path="/projects/:project" element={<ProjectPage />} />
      <Route path="/projects/:project/channels/:channel" element={<ChannelPage />} />
      <Route path="/projects/:project/updates" element={<ProjectPage />} />
      <Route path="/projects/:project/updates/:updateId" element={<UpdateDetailPage />} />
      <Route path="/projects/:project/devices" element={<DevicesPage />} />
    </Routes>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <Gate />
      </BrowserRouter>
    </AuthProvider>
  );
}
