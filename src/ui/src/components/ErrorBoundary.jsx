import { Alert, AlertIcon, Box, Button, Text, VStack } from "@chakra-ui/react";
import { Component } from "react";

/**
 * Shows a message and a way out when something below it throws while rendering. Without one React
 * unmounts the whole app and the user is left with an empty window.
 *
 * `resetKey` clears the error when it changes (the route, so navigating away recovers).
 */
export class ErrorBoundary extends Component {
  state = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error) {
    return { error };
  }

  static getDerivedStateFromProps(props, state) {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  componentDidCatch(error, info) {
    console.error("Page failed to render", error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <Box p={{ base: 4, md: 6 }}>
        <Alert status="error" flexDirection="column" alignItems="flex-start" gap={3}>
          <VStack align="flex-start" spacing={1}>
            <Text fontWeight="semibold" display="flex" alignItems="center">
              <AlertIcon />
              This page could not be shown
            </Text>
            <Text fontSize="sm">
              Something went wrong displaying it. Your funds are not affected: nothing is sent without your wallet&apos;s
              approval. Reload to try again.
            </Text>
          </VStack>
          <Button variant="solid" size="md" onClick={() => window.location.reload()}>
            Reload
          </Button>
        </Alert>
      </Box>
    );
  }
}
