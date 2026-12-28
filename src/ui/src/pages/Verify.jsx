import {
  Alert,
  AlertIcon as ChakraAlertIcon,
  Box,
  Button,
  Code,
  Heading,
  HStack,
  ListItem,
  OrderedList,
  SimpleGrid,
  Spinner,
  Stack,
  Table,
  TableContainer,
  Tbody,
  Td,
  Text,
  Tfoot,
  Th,
  Thead,
  Tr,
  VStack,
} from "@chakra-ui/react";
import { useCallback, useState } from "react";
import { Address } from "../components/Address";
import { AlertIcon, CheckIcon, ShieldCheckIcon } from "../components/icons";
import { LastChecked } from "../components/LastChecked";
import { usePageMeta } from "../hooks/usePageMeta";
import { usePolling } from "../hooks/usePolling";
import { bridgeApi, errorOf } from "../lib/bridgeApi";
import { browserReserves, cachedBrowserReserves } from "../lib/browserReserves";
import { ethAddressUrl, lbcAddressUrl } from "../lib/contracts";
import { formatLbc } from "../lib/format";
import { lbcSupplyAt } from "../lib/lbcSupply";
import { computeRoot } from "../lib/merkle";

const POLL_MS = 120_000;
/** Reserves are rebuilt on the hour; a snapshot older than this means a rebuild was missed. */
const STALE_MS = 90 * 60_000;

/** Whole minutes since the snapshot was built, when that is long enough to warn about. */
function staleMinutes(timestamp) {
  const age = Date.now() - Date.parse(timestamp);
  return age > STALE_MS ? Math.floor(age / 60_000) : null;
}

function StatTile({ label, value, unit }) {
  return (
    <Box layerStyle="card" p={4}>
      <Text textStyle="helper">{label}</Text>
      <Text fontSize="2xl" fontWeight="semibold" mt={1}>
        {value}{" "}
        <Text as="span" fontSize="md" fontWeight="medium" color="fg.muted">
          {unit}
        </Text>
      </Text>
    </Box>
  );
}

function BackingHero({ data }) {
  const ok = data.fullyBacked;
  const pct =
    data.backingBps == null ? "—" : `${(data.backingBps / 100).toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`;
  return (
    <Box layerStyle="card" p={{ base: 4, md: 6 }}>
      <Text textStyle="helper">LBC in reserve per wLBC in circulation</Text>
      <Text fontSize={{ base: "5xl", md: "6xl" }} fontWeight="semibold" lineHeight="1.1" mt={1}>
        {pct}
      </Text>
      {/* Status carries an icon and a label, never colour alone. */}
      <HStack
        mt={3}
        spacing={2}
        color={ok ? "green.700" : "orange.700"}
        _dark={{ color: ok ? "green.300" : "orange.300" }}
      >
        {ok ? <ShieldCheckIcon /> : <AlertIcon />}
        <Text fontWeight="semibold">{ok ? "Fully backed" : "Under-backed"}</Text>
      </HStack>
      <Text textStyle="helper" mt={2}>
        {data.backingBps == null
          ? "No wLBC has been minted yet."
          : ok
            ? "Deposits cover every wLBC. They can exceed supply while deposits wait to be minted or unwraps wait to be paid."
            : "Deposits are below supply."}
      </Text>
    </Box>
  );
}

const RING_RADIUS = 52;
const RING_WIDTH = 16;

/** Ring showing how much of all LBC issued so far is wrapped as wLBC. */
function SupplyShare({ data }) {
  const total = lbcSupplyAt(data.asOf.lbcHeight);
  const wrapped = BigInt(data.supply);
  // Millionths of the total keep the division in bigint; the share itself is small.
  const share = Number((wrapped * 1_000_000n) / total) / 10_000;
  const pct = `${share.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
  const rows = [
    { label: "Wrapped as wLBC", value: formatLbc(wrapped, 0), swatch: "accent.fg" },
    { label: "Native LBC", value: formatLbc(total - wrapped, 0), swatch: "border.default" },
  ];
  return (
    <Box as="section" aria-labelledby="share-heading" layerStyle="card" p={{ base: 4, md: 6 }}>
      <Heading id="share-heading" as="h2" size="md" mb={1}>
        Share of LBC supply
      </Heading>
      <Text textStyle="helper" mb={4}>
        wLBC in circulation against all LBC issued by block {data.asOf.lbcHeight.toLocaleString("en-US")}.
      </Text>
      <Stack direction={{ base: "column", sm: "row" }} spacing={{ base: 4, sm: 8 }} align="center">
        <Box position="relative" boxSize="140px" flexShrink={0}>
          <Box
            as="svg"
            viewBox="0 0 120 120"
            boxSize="100%"
            transform="rotate(-90deg)"
            role="img"
            aria-label={`${pct} of all LBC is wrapped as wLBC`}
          >
            <Box
              as="circle"
              cx="60"
              cy="60"
              r={RING_RADIUS}
              fill="none"
              stroke="border.default"
              strokeWidth={RING_WIDTH}
            />
            <Box
              as="circle"
              cx="60"
              cy="60"
              r={RING_RADIUS}
              fill="none"
              stroke="accent.fg"
              strokeWidth={RING_WIDTH}
              pathLength="100"
              strokeDasharray={`${share} ${100 - share}`}
            />
          </Box>
          <VStack position="absolute" inset={0} justify="center" spacing={0}>
            <Text fontSize="xl" fontWeight="semibold" lineHeight="1.2" sx={{ fontVariantNumeric: "tabular-nums" }}>
              {pct}
            </Text>
            <Text textStyle="helper" fontSize="xs">
              wrapped
            </Text>
          </VStack>
        </Box>
        <Stack spacing={2} flex="1" w="full" fontSize="sm">
          {rows.map((row) => (
            <HStack key={row.label} justify="space-between">
              <HStack spacing={2}>
                <Box boxSize={3} borderRadius="sm" bg={row.swatch} flexShrink={0} />
                <Text color="fg.muted">{row.label}</Text>
              </HStack>
              <Text sx={{ fontVariantNumeric: "tabular-nums" }}>{row.value}</Text>
            </HStack>
          ))}
          <HStack justify="space-between" pt={2} borderTopWidth="1px" borderColor="border.default">
            <Text fontWeight="medium">LBC issued</Text>
            <Text fontWeight="medium" sx={{ fontVariantNumeric: "tabular-nums" }}>
              {formatLbc(total, 0)}
            </Text>
          </HStack>
        </Stack>
      </Stack>
    </Box>
  );
}

function MerkleCard({ data }) {
  const [result, setResult] = useState(null);
  const recompute = () => {
    const root = computeRoot(data.merkle.leaves, data.asOf.lbcHeight);
    setResult({ root, matches: root === data.merkle.root });
  };
  return (
    <Box as="section" aria-labelledby="merkle-heading" layerStyle="card" p={{ base: 4, md: 6 }}>
      <Heading id="merkle-heading" as="h2" size="md" mb={2}>
        Merkle root
      </Heading>
      <Text textStyle="helper" mb={3}>
        A single hash committing to every reserve balance below at LBC block{" "}
        {data.asOf.lbcHeight.toLocaleString("en-US")}. Change any balance and the root changes.
      </Text>
      <Address value={data.merkle.root} truncate="mobile" copyable label="Merkle root" />
      <Stack spacing={1} mt={4}>
        <Text fontSize="sm" fontWeight="medium">
          Construction
        </Text>
        <Code fontSize="xs" p={2} whiteSpace="pre-wrap" wordBreak="break-word">
          {`leaf   = ${data.merkle.leafFormat}\n${data.merkle.pairing}`}
        </Code>
      </Stack>
      <HStack mt={4} spacing={3} flexWrap="wrap">
        <Button variant="solid" size="md" onClick={recompute}>
          Recompute in your browser
        </Button>
        {result && (
          <HStack
            role="status"
            spacing={2}
            color={result.matches ? "green.700" : "red.700"}
            _dark={{ color: result.matches ? "green.300" : "red.300" }}
          >
            {result.matches ? <CheckIcon boxSize={5} /> : <AlertIcon />}
            <Text fontWeight="semibold">{result.matches ? "Root matches" : "Root does not match"}</Text>
          </HStack>
        )}
      </HStack>
      <Text textStyle="helper" mt={3}>
        Roots are computed every hour from public chain data. Publishing them on Ethereum as signed attestations is planned.
      </Text>
    </Box>
  );
}

export function Verify() {
  usePageMeta("/verify");

  // The bridge's stored snapshot when it answers; otherwise the same figures worked out here from
  // public data (lib/browserReserves.js), so the page does not depend on the bridge being up.
  const fetchReserves = useCallback(async () => {
    let bridgeError;
    try {
      const res = await bridgeApi.reserves();
      if (res.ok && res.data?.asOf) return res.data;
      bridgeError = errorOf(res, "Could not load reserves");
    } catch (err) {
      bridgeError = err.message || String(err);
    }
    try {
      return await browserReserves();
    } catch (err) {
      throw new Error(`${bridgeError} Working them out in your browser failed too: ${err.message || err}`);
    }
  }, []);
  const { data: fresh, error, loading, updatedAt, refresh } = usePolling(fetchReserves, POLL_MS, true, [fetchReserves]);
  // What this browser worked out last time, shown until the first answer arrives.
  const [remembered] = useState(cachedBrowserReserves);
  const data = fresh ?? remembered;
  const fromBrowser = data?.source === "browser";

  const staleFor = !fromBrowser && data?.asOf?.timestamp ? staleMinutes(data.asOf.timestamp) : null;

  return (
    <VStack spacing={8} align="stretch">
      <VStack align="stretch" spacing={2}>
        <Heading as="h1" size="xl">
          Verify reserves
        </Heading>
        <Text textStyle="lead">
          Every wLBC should be backed by one LBC in custody. This page shows the evidence from public chain data, with a
          Merkle root you can recompute yourself.
        </Text>
      </VStack>

      {error && (
        <Alert status="error">
          <ChakraAlertIcon />
          {error}
        </Alert>
      )}

      {staleFor != null && (
        <Alert status="warning">
          <ChakraAlertIcon />
          These figures were last updated {staleFor.toLocaleString("en-US")} minutes ago. They normally refresh every
          hour; the block numbers below show the moment they describe.
        </Alert>
      )}

      {fromBrowser && (
        <Alert status="info">
          <ChakraAlertIcon />
          <Text>
            The bridge&apos;s own reserves snapshot is not available right now, so these figures were worked out in your
            browser from public data: the Bridge&apos;s events on Ethereum, the deposits xpub below, and balances from
            the LBRY chainquery index{fresh ? "" : " (from your last visit, refreshing now)"}.
          </Text>
        </Alert>
      )}

      {!data ? (
        !error && (
          <HStack>
            <Spinner size="sm" />
            <Text>Reading both chains…</Text>
          </HStack>
        )
      ) : (
        <>
          <Stack spacing={3}>
            <HStack justify="space-between" flexWrap="wrap" gap={2}>
              <Text textStyle="helper">
                LBC block {data.asOf.lbcHeight.toLocaleString("en-US")} · Ethereum block{" "}
                {data.asOf.ethBlock.toLocaleString("en-US")}
              </Text>
              <LastChecked updatedAt={updatedAt} intervalMs={POLL_MS} loading={loading} onRefresh={refresh} />
            </HStack>
            <BackingHero data={data} />
            <SimpleGrid columns={{ base: 1, md: 2 }} spacing={3}>
              <StatTile label="wLBC in circulation" value={formatLbc(data.supply)} unit="wLBC" />
              <StatTile label="LBC in deposit addresses" value={formatLbc(data.reserves)} unit="LBC" />
            </SimpleGrid>
          </Stack>

          <SupplyShare data={data} />

          <Box as="section" aria-labelledby="balances-heading">
            <Heading id="balances-heading" as="h2" size="md" mb={3}>
              Reserve balances
            </Heading>
            <TableContainer layerStyle="card">
              <Table size="sm">
                <Thead>
                  <Tr>
                    <Th>Deposit address</Th>
                    <Th isNumeric>Confirmed balance</Th>
                  </Tr>
                </Thead>
                <Tbody>
                  {data.merkle.leaves.map((l) => (
                    <Tr key={l.lbcAddress}>
                      <Td>
                        <Address
                          value={l.lbcAddress}
                          truncate="mobile"
                          copyable
                          href={lbcAddressUrl(l.lbcAddress)}
                          label="reserve address"
                          fontSize="xs"
                        />
                      </Td>
                      <Td isNumeric sx={{ fontVariantNumeric: "tabular-nums" }}>
                        {formatLbc(l.balance)} LBC
                      </Td>
                    </Tr>
                  ))}
                </Tbody>
                <Tfoot>
                  <Tr>
                    <Th>Total</Th>
                    <Th isNumeric sx={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatLbc(data.reserves)} LBC
                    </Th>
                  </Tr>
                </Tfoot>
              </Table>
            </TableContainer>
          </Box>

          <MerkleCard data={data} />

          <Box as="section" aria-labelledby="diy-heading" layerStyle="card" p={{ base: 4, md: 6 }}>
            <Heading id="diy-heading" as="h2" size="md" mb={3}>
              Check it yourself
            </Heading>
            <Stack spacing={3}>
              <Stack spacing={1}>
                <Text fontSize="sm" fontWeight="medium">
                  Deposit addresses, {data.xpubs.depositsPath}
                </Text>
                <Address value={data.xpubs.deposits} truncate copyable label="deposits xpub" />
              </Stack>
              <OrderedList spacing={1} fontSize="sm" pl={1}>
                <ListItem>
                  List every recipient of the Bridge&apos;s <Code fontSize="xs">Wrapped</Code> events on Etherscan.
                </ListItem>
                <ListItem>
                  Derive each one&apos;s deposit addresses from the deposits xpub using the path above: n = 0, 1, …
                  until an address has no history, plus the legacy address without /n.
                </ListItem>
                <ListItem>Sum the confirmed balances of those addresses on any LBRY explorer or node.</ListItem>
                <ListItem>
                  Compare with <Code fontSize="xs">totalSupply()</Code> of the{" "}
                  <a
                    href={ethAddressUrl(data.contracts.chainId, data.contracts.token)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    wLBC contract
                  </a>{" "}
                  and recompute the Merkle root from the balances.
                </ListItem>
              </OrderedList>
            </Stack>
          </Box>
        </>
      )}
    </VStack>
  );
}
