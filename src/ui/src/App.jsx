import { Box, VStack } from "@chakra-ui/react";
import { BrowserRouter as Router, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Header } from "./components/Header";
import { IntroBanner } from "./components/IntroBanner";
import { PageContainer } from "./components/PageContainer";
import { Donate } from "./pages/Donate";
import { NotFound } from "./pages/NotFound";
import { Supply } from "./pages/Supply";
import { Trade } from "./pages/Trade";
import { Unwrap } from "./pages/Unwrap";
import { Verify } from "./pages/Verify";
import { Wrap } from "./pages/Wrap";

/** Catches a page that fails to render, keeping the header usable; moving to another page clears it. */
function RouteBoundary({ children }) {
  const { pathname } = useLocation();
  return <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>;
}

export function App() {
  return (
    <Router>
      <Box minH="100vh">
        <Header />
        <PageContainer as="main" py={{ base: 6, md: 10 }}>
          <VStack spacing={8} align="stretch">
            <IntroBanner />
            <RouteBoundary>
              <Routes>
                <Route path="/" element={<Wrap />} />
                <Route path="/wrap" element={<Navigate to="/" replace />} />
                <Route path="/unwrap" element={<Unwrap />} />
                <Route path="/trade" element={<Trade />} />
                <Route path="/supply" element={<Supply />} />
                <Route path="/verify" element={<Verify />} />
                <Route path="/donate" element={<Donate />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </RouteBoundary>
          </VStack>
        </PageContainer>
      </Box>
    </Router>
  );
}

export default App;
