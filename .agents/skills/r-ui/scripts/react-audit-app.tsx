/**
 * React fixture app for scripts/react-audit.mjs.
 * Mounts the real reference implementations from
 * references/r-ui-compound-components.tsx (no showcase clones) so the
 * audit can drive their actual keyboard flows in Chrome.
 */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Accordion,
  Alert,
  AreaChart,
  Avatar,
  AvatarGroup,
  Badge,
  BarChart,
  Breadcrumb,
  Card,
  CheckboxCardGroup,
  CopyButton,
  EmptyState,
  FieldGroup,
  Form,
  FormActions,
  FormErrorSummary,
  FormGrid,
  FormSection,
  CheckboxGroup,
  ColorSwatchPicker,
  Combobox,
  CommandPalette,
  CurrencyInput,
  DataTable,
  DatePicker,
  DateRangePicker,
  DateTimePicker,
  DestructiveConfirmDialog,
  DonutChart,
  Drawer,
  DropdownMenu,
  Dropzone,
  DualRangeSlider,
  FadeRail,
  Gauge,
  InputWithSelect,
  JsonViewer,
  KeyValueListInput,
  Modal,
  MonthPicker,
  MultiSelect,
  NumberStepper,
  OtpInput,
  Pagination,
  PasswordField,
  ProgressBar,
  RadioCardGroup,
  SearchableSelect,
  SegmentedControl,
  Select,
  Skeleton,
  SliderField,
  Sparkline,
  Spinner,
  StatCard,
  Stepper,
  SwitchField,
  Tabs,
  TagInput,
  TextField,
  Textarea,
  TimePicker,
  Timeline,
  ToastItem,
  ToastProvider,
  ToastStack,
  Tooltip,
  ToggleGroup,
  TreeView,
  useToast,
} from '../references/r-ui-compound-components';
import { RUiThemeSwitcher } from '../references/r-ui-theme-switcher';

type Row = { id: string; node: string; p95: number };

const TABLE_ROWS: Row[] = [
  { id: 'eu1', node: 'edge-eu-01', p95: 142 },
  { id: 'us1', node: 'edge-us-01', p95: 96 },
  { id: 'batch', node: 'batch-runner-03', p95: 320 },
];

function App() {
  const [sel, setSel] = useState('eu');
  const [searchVal, setSearchVal] = useState('amelia');
  const [date, setDate] = useState<string | null>('2026-12-10');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteResult, setPaletteResult] = useState('');
  const [sortKey, setSortKey] = useState('p95');
  const [sortAsc, setSortAsc] = useState(true);
  const [multiValues, setMultiValues] = useState<string[]>(['eu']);
  const [comboValue, setComboValue] = useState('');
  const [createdValue, setCreatedValue] = useState('');
  const [timeValue, setTimeValue] = useState('09:00');
  const [treeSelected, setTreeSelected] = useState('eu1');
  const [tabValue, setTabValue] = useState('overview');
  const [modalOpen, setModalOpen] = useState(false);
  const [checkValues, setCheckValues] = useState<string[]>(['email']);
  const [switchOn, setSwitchOn] = useState(false);
  const [sliderValue, setSliderValue] = useState(40);
  const [dualRange, setDualRange] = useState<[number, number]>([20, 80]);
  const [tags, setTags] = useState<string[]>(['edge', 'prod']);
  const [stepValue, setStepValue] = useState(2);
  const [otpValue, setOtpValue] = useState('');
  const [swatchValue, setSwatchValue] = useState('#38bdf8');
  const [dropFiles, setDropFiles] = useState<Array<{ id: string; name: string; size: number }>>([]);
  const [segmentValue, setSegmentValue] = useState('7d');
  const [radioValue, setRadioValue] = useState('auto');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuResult, setMenuResult] = useState('');
  const [rangeValue, setRangeValue] = useState<{ start: string | null; end: string | null }>({ start: null, end: null });
  const [monthValue, setMonthValue] = useState<string | null>('2026-12');
  const [currencyValue, setCurrencyValue] = useState('12500');
  const [textValue, setTextValue] = useState('');
  const [comboText, setComboText] = useState('edge-eu-01');
  const [comboSelect, setComboSelect] = useState('https');
  const [kvRows, setKvRows] = useState([
    { id: 'kv1', key: 'env', value: 'production' },
  ]);
  const [toggleValue, setToggleValue] = useState('auto');
  const [cardChecks, setCardChecks] = useState<string[]>(['tls']);
  const [destructiveOpen, setDestructiveOpen] = useState(false);
  const [destructiveDone, setDestructiveDone] = useState('');
  const [stepCurrent, setStepCurrent] = useState('profile');
  const [stepClicked, setStepClicked] = useState('');
  const [alertDismissed, setAlertDismissed] = useState('');
  const [crumbClicked, setCrumbClicked] = useState('');
  const [pageNum, setPageNum] = useState(1);
  const [dateTimeValue, setDateTimeValue] = useState({ date: '2026-12-10', time: '09:00' });
  const [emptyClicked, setEmptyClicked] = useState('');
  const [textareaValue, setTextareaValue] = useState('');
  const [toastDirectDismissed, setToastDirectDismissed] = useState('');
  const [directToasts, setDirectToasts] = useState([
    { id: 'direct-1', intent: 'success' as const, title: 'Direct stack toast', message: 'Rendered without provider', duration: 0 },
  ]);
  const [directItemVisible, setDirectItemVisible] = useState(true);
  const [formSubmitted, setFormSubmitted] = useState('');

  const sortedRows = [...TABLE_ROWS].sort((a, b) =>
    sortAsc ? a.p95 - b.p95 : b.p95 - a.p95,
  );

  return (
    <ToastProvider>
    <main style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 560 }}>
      <h1>React fixture</h1>

      <section id="fixture-select">
        <h2>Select</h2>
        <Select value={sel} onChange={setSel} label="Region">
          <Select.Trigger placeholder="Choose region" />
          <Select.Content>
            <Select.Option value="eu">Europe (eu-west)</Select.Option>
            <Select.Option value="us">United States (us-east)</Select.Option>
            <Select.Option value="ap">Asia Pacific (ap-south)</Select.Option>
          </Select.Content>
        </Select>
        <div id="selectValue">{sel}</div>
      </section>

      <section id="fixture-searchable">
        <h2>SearchableSelect</h2>
        <SearchableSelect
          label="Assignee"
          value={searchVal}
          onChange={setSearchVal}
          options={[
            { value: 'amelia', label: 'Amelia Mahesa — ops' },
            { value: 'rafi', label: 'Rafi Cahyadi — platform' },
            { value: 'bagus', label: 'Bagus Prasetyo — sre' },
          ]}
        />
        <div id="searchableValue">{searchVal}</div>
      </section>

      <section id="fixture-datepicker">
        <h2>DatePicker</h2>
        <DatePicker value={date} onChange={setDate} label="Maintenance date" />
        <div id="dateValue">{date ?? 'none'}</div>
      </section>

      <section id="fixture-command">
        <h2>CommandPalette</h2>
        <button type="button" id="openPaletteBtn" onClick={() => setPaletteOpen(true)}>
          Open command palette
        </button>
        <div id="paletteValue">{paletteResult || 'none'}</div>
        <CommandPalette
          isOpen={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          items={[
            { id: 'dash', label: 'Open telemetry dashboard', onSelect: () => setPaletteResult('dashboard') },
            { id: 'bill', label: 'Billing & quota', group: 'Actions', onSelect: () => setPaletteResult('billing') },
            { id: 'fleet', label: 'Edge fleet nodes', group: 'Navigate', onSelect: () => setPaletteResult('fleet') },
          ]}
        />
      </section>

      <section id="fixture-datatable">
        <h2>DataTable</h2>
        <DataTable<Row>
          columns={[
            { key: 'node', header: 'Node' },
            { key: 'p95', header: 'p95 latency', sortable: true, numeric: true },
          ]}
          rows={sortedRows}
          sortKey={sortKey}
          sortAsc={sortAsc}
          onSort={(key) => {
            if (key === sortKey) setSortAsc((v) => !v);
            else {
              setSortKey(key);
              setSortAsc(true);
            }
          }}
        />
      </section>

      <section id="fixture-multiselect">
        <h2>MultiSelect</h2>
        <MultiSelect
          label="Regions"
          options={[
            { value: 'eu', label: 'Europe (eu-west)' },
            { value: 'us', label: 'United States (us-east)' },
            { value: 'ap', label: 'Asia Pacific (ap-south)' },
          ]}
          selectedValues={multiValues}
          onChange={setMultiValues}
        />
        <div id="multiValue">{multiValues.join(',') || 'none'}</div>
      </section>

      <section id="fixture-combobox">
        <h2>Combobox</h2>
        <Combobox
          label="Home region"
          options={[
            { value: 'eu', label: 'Europe (eu-west)' },
            { value: 'us', label: 'United States (us-east)' },
            { value: 'ap', label: 'Asia Pacific (ap-south)' },
          ]}
          value={comboValue}
          onChange={setComboValue}
          onCreateOption={(v) => setCreatedValue(v)}
        />
        <div id="comboValue">{comboValue || 'none'}</div>
        <div id="createdValue">{createdValue || 'none'}</div>
      </section>

      <section id="fixture-timepicker">
        <h2>TimePicker</h2>
        <TimePicker value={timeValue} onChange={setTimeValue} />
        <div id="timeValue">{timeValue}</div>
      </section>

      <section id="fixture-treeview">
        <h2>TreeView</h2>
        <TreeView
          selectedId={treeSelected}
          onSelect={setTreeSelected}
          nodes={[
            {
              id: 'eu',
              label: 'eu-west-1a',
              children: [
                { id: 'eu1', label: 'edge-eu-01' },
                { id: 'eu2', label: 'edge-eu-02' },
              ],
            },
            { id: 'us', label: 'us-east-1', children: [{ id: 'us1', label: 'edge-us-01' }] },
          ]}
        />
        <div id="treeValue">{treeSelected}</div>
      </section>

      <section id="fixture-tabs">
        <h2>Tabs</h2>
        <Tabs
          value={tabValue}
          onChange={setTabValue}
          items={[
            { id: 'overview', label: 'Overview' },
            { id: 'telemetry', label: 'Telemetry' },
            { id: 'access', label: 'Access' },
          ]}
        />
        <div role="tabpanel" id={`r-ui-tab-panel-${tabValue}`} aria-labelledby={`r-ui-tab-${tabValue}`}>
          {tabValue === 'overview' && <p>Gateway overview content</p>}
          {tabValue === 'telemetry' && <p>Telemetry streams content</p>}
          {tabValue === 'access' && <p>Access grants content</p>}
        </div>
        <div id="tabValue">{tabValue}</div>
      </section>

      <section id="fixture-modal">
        <h2>Modal</h2>
        <button type="button" id="openModalBtn" onClick={() => setModalOpen(true)}>
          Open modal
        </button>
        <Modal isOpen={modalOpen} onClose={() => setModalOpen(false)}>
          <Modal.Header>
            <Modal.Title>Delete gateway draft</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <p>Draft gateway gw-19 will be removed permanently.</p>
            <button type="button" id="modalReviewBtn">
              Review details
            </button>
          </Modal.Body>
          <Modal.Footer>
            <Modal.Close>Cancel</Modal.Close>
          </Modal.Footer>
        </Modal>
      </section>

      <section id="fixture-checkboxgroup">
        <h2>CheckboxGroup</h2>
        <CheckboxGroup
          label="Alert channels"
          options={[
            { value: 'email', label: 'Email alerts' },
            { value: 'pager', label: 'PagerDuty service' },
          ]}
          selectedValues={checkValues}
          onChange={setCheckValues}
        />
        <div id="checkValue">{checkValues.join(',') || 'none'}</div>
      </section>

      <section id="fixture-switch">
        <h2>SwitchField</h2>
        <SwitchField title="Auto-restart on failure" checked={switchOn} onChange={setSwitchOn} />
        <div id="switchValue">{String(switchOn)}</div>
      </section>

      <section id="fixture-slider">
        <h2>SliderField + DualRangeSlider</h2>
        <SliderField label="Latency budget" value={sliderValue} onChange={setSliderValue} unit="ms" />
        <div id="sliderValue">{sliderValue}</div>
        <DualRangeSlider label="Window" value={dualRange} onChange={setDualRange} unit="ms" />
        <div id="dualValue">{dualRange.join('-')}</div>
      </section>

      <section id="fixture-taginput">
        <h2>TagInput</h2>
        <TagInput label="Tags" tags={tags} onChange={setTags} />
        <div id="tagValue">{tags.join(',') || 'none'}</div>
      </section>

      <section id="fixture-stepper">
        <h2>NumberStepper</h2>
        <NumberStepper label="Replicas" value={stepValue} onChange={setStepValue} min={0} max={10} />
        <div id="stepValue">{stepValue}</div>
      </section>

      <section id="fixture-otp">
        <h2>OtpInput</h2>
        <OtpInput label="Verification code" length={4} value={otpValue} onChange={setOtpValue} />
        <div id="otpValue">{otpValue || 'none'}</div>
      </section>

      <section id="fixture-swatch">
        <h2>ColorSwatchPicker</h2>
        <ColorSwatchPicker
          label="Accent"
          value={swatchValue}
          onChange={setSwatchValue}
          swatches={[
            { value: '#38bdf8', label: 'Sky' },
            { value: '#10b981', label: 'Emerald' },
            { value: '#f43f5e', label: 'Rose' },
          ]}
        />
        <div id="swatchValue">{swatchValue}</div>
      </section>

      <section id="fixture-dropzone">
        <h2>Dropzone</h2>
        <Dropzone
          files={dropFiles}
          onFilesAdded={(list) =>
            setDropFiles((prev) => [
              ...prev,
              ...Array.from(list).map((f, i) => ({ id: `${f.name}-${prev.length + i}`, name: f.name, size: f.size })),
            ])
          }
          onRemoveFile={(id) => setDropFiles((prev) => prev.filter((f) => f.id !== id))}
        />
        <div id="dropValue">{dropFiles.map((f) => f.name).join(',') || 'none'}</div>
      </section>

      <section id="fixture-accordion">
        <h2>Accordion</h2>
        <Accordion
          items={[
            { id: 'retention', title: 'Retention policy', content: 'Telemetry retained 30 days hot.' },
            { id: 'encryption', title: 'Encryption at rest', content: 'AES-256 with per-tenant keys.' },
          ]}
        />
      </section>

      <section id="fixture-segmented">
        <h2>SegmentedControl</h2>
        <SegmentedControl
          value={segmentValue}
          onChange={setSegmentValue}
          options={[
            { value: '24h', label: '24h' },
            { value: '7d', label: '7d' },
            { value: '30d', label: '30d' },
          ]}
        />
        <div id="segmentValue">{segmentValue}</div>
      </section>

      <section id="fixture-radiogroup">
        <h2>RadioCardGroup</h2>
        <RadioCardGroup
          value={radioValue}
          onChange={setRadioValue}
          options={[
            { value: 'auto', label: 'Automatic rollout' },
            { value: 'manual', label: 'Manual approval' },
          ]}
        />
        <div id="radioValue">{radioValue}</div>
      </section>

      <section id="fixture-drawer">
        <h2>Drawer</h2>
        <button type="button" id="openDrawerBtn" onClick={() => setDrawerOpen(true)}>
          Open inspector
        </button>
        <Drawer isOpen={drawerOpen} onClose={() => setDrawerOpen(false)} title="Node inspector">
          <p>edge-eu-01 details</p>
          <button type="button" id="drawerActionBtn">
            Drawer action
          </button>
        </Drawer>
      </section>

      <section id="fixture-dropdown">
        <h2>DropdownMenu</h2>
        <DropdownMenu
          triggerLabel="Node actions"
          items={[
            { id: 'restart', label: 'Restart node', onSelect: () => setMenuResult('restart') },
            { id: 'drain', label: 'Drain traffic', onSelect: () => setMenuResult('drain') },
          ]}
        />
        <div id="menuValue">{menuResult || 'none'}</div>
      </section>

      <section id="fixture-theme-switcher">
        <h2>RUiThemeSwitcher</h2>
        <RUiThemeSwitcher />
      </section>

      <section id="fixture-daterange">
        <h2>DateRangePicker</h2>
        <DateRangePicker value={rangeValue} onChange={(v) => setRangeValue({ start: v.start, end: v.end })} />
        <div id="rangeValue">{rangeValue.start ?? 'none'}..{rangeValue.end ?? 'none'}</div>
      </section>

      <section id="fixture-month">
        <h2>MonthPicker</h2>
        <MonthPicker value={monthValue} onChange={setMonthValue} />
        <div id="monthValue">{monthValue ?? 'none'}</div>
      </section>

      <section id="fixture-currency">
        <h2>CurrencyInput</h2>
        <CurrencyInput id="currencyInput" label="Budget (IDR)" currency="IDR" value={currencyValue} onChange={setCurrencyValue} />
        <div id="currencyValue">{currencyValue}</div>
      </section>

      <section id="fixture-textfield">
        <h2>TextField + PasswordField</h2>
        <TextField id="textFieldInput" label="Gateway name" value={textValue} onChange={(e) => setTextValue(e.target.value)} clearable onClear={() => setTextValue('')} hint="Lowercase region-prefixed name" />
        <div id="textValue">{textValue || 'none'}</div>
        <PasswordField id="passwordInput" label="Bootstrap token" />
      </section>

      <section id="fixture-inputwithselect">
        <h2>InputWithSelect</h2>
        <InputWithSelect
          id="comboTextInput"
          label="Endpoint"
          value={{ text: comboText, selected: comboSelect }}
          onChange={(v) => { setComboText(v.text); setComboSelect(v.selected); }}
          options={[
            { value: 'https', label: 'https://' },
            { value: 'http', label: 'http://' },
            { value: 'ws', label: 'ws://' },
          ]}
        />
        <div id="inputSelectValue">{comboSelect} {comboText}</div>
      </section>

      <section id="fixture-kv">
        <h2>KeyValueListInput</h2>
        <KeyValueListInput label="Tags" rows={kvRows} onChange={setKvRows} />
        <div id="kvValue">{kvRows.map((r) => `${r.key}=${r.value}`).join(',') || 'none'}</div>
      </section>

      <section id="fixture-toggle">
        <h2>ToggleGroup</h2>
        <ToggleGroup
          label="Rollout mode"
          value={toggleValue}
          onChange={setToggleValue}
          options={[
            { value: 'auto', label: 'Auto' },
            { value: 'manual', label: 'Manual' },
          ]}
        />
        <div id="toggleValue">{toggleValue}</div>
      </section>

      <section id="fixture-checkboxcards">
        <h2>CheckboxCardGroup</h2>
        <CheckboxCardGroup
          label="Hardening checks"
          options={[
            { value: 'tls', label: 'TLS 1.3 enforced' },
            { value: 'mfa', label: 'MFA required' },
          ]}
          selectedValues={cardChecks}
          onChange={setCardChecks}
        />
        <div id="cardCheckValue">{cardChecks.join(',') || 'none'}</div>
      </section>

      <section id="fixture-destructive">
        <h2>DestructiveConfirmDialog</h2>
        <button type="button" id="openDestructiveBtn" onClick={() => setDestructiveOpen(true)}>
          Deactivate gateway
        </button>
        <div id="destructiveValue">{destructiveDone || 'none'}</div>
        <DestructiveConfirmDialog
          isOpen={destructiveOpen}
          onClose={() => setDestructiveOpen(false)}
          onConfirm={() => setDestructiveDone('confirmed')}
          title="Deactivate gateway"
          description="gw-19 will stop receiving traffic."
          confirmPhrase="deactivate"
        />
      </section>

      <section id="fixture-stepper">
        <h2>Stepper</h2>
        <Stepper
          current={stepCurrent}
          onStepClick={(id) => { setStepCurrent(id); setStepClicked(id); }}
          steps={[
            { id: 'region', label: 'Region' },
            { id: 'profile', label: 'Profile' },
            { id: 'review', label: 'Review' },
          ]}
        />
        <div id="stepperValue">{stepClicked || 'none'}</div>
      </section>

      <section id="fixture-faderail">
        <h2>FadeRail</h2>
        <FadeRail>
          <span>edge-eu-01</span>
          <span>edge-eu-02</span>
          <span>edge-us-01</span>
        </FadeRail>
      </section>

      <section id="fixture-toast">
        <h2>ToastProvider / useToast</h2>
        <ToastProbe />
        <div id="toastProbeValue">ready</div>
      </section>

      <section id="fixture-alert">
        <h2>Alert</h2>
        <Alert intent="error" dismissible onDismiss={() => setAlertDismissed('dismissed')}>
          <Alert.Title>Node endpoint unreachable</Alert.Title>
          <Alert.Description>edge-eu-01 stopped reporting heartbeats 4 minutes ago.</Alert.Description>
        </Alert>
        <div id="alertValue">{alertDismissed || 'visible'}</div>
      </section>

      <section id="fixture-breadcrumb">
        <h2>Breadcrumb</h2>
        <Breadcrumb
          items={[
            { id: 'fleet', label: 'Fleet', onClick: () => setCrumbClicked('fleet') },
            { id: 'region', label: 'eu-west-1a', onClick: () => setCrumbClicked('region') },
            { id: 'self', label: 'edge-eu-01' },
          ]}
        />
        <div id="crumbValue">{crumbClicked || 'none'}</div>
      </section>

      <section id="fixture-jsonviewer">
        <h2>JsonViewer</h2>
        <JsonViewer value={{ node: 'edge-eu-01', health: { p95: 142, replicas: 4 } }} initialDepth={1} />
      </section>

      <section id="fixture-pagination">
        <h2>Pagination</h2>
        <Pagination page={pageNum} totalPages={3} onPageChange={setPageNum} />
        <div id="pageValue">{pageNum}</div>
      </section>

      <section id="fixture-tooltip">
        <h2>Tooltip</h2>
        <Tooltip content="Replicas scale automatically">
          <button type="button" id="tooltipTrigger">
            Hover or focus me
          </button>
        </Tooltip>
      </section>

      <section id="fixture-datetime">
        <h2>DateTimePicker</h2>
        <DateTimePicker label="Maintenance window" value={dateTimeValue} onChange={setDateTimeValue} />
        <div id="dateTimeValue">{dateTimeValue.date} {dateTimeValue.time}</div>
      </section>

      <section id="fixture-charts">
        <h2>Charts (AT labels)</h2>
        <div id="chartArea">
          <AreaChart
            series={[{ label: 'Requests', values: [820, 940, 1240] }]}
            labels={['00:00', '12:00', '18:00']}
            width={320}
            height={120}
          />
        </div>
        <div id="chartBars">
          <BarChart
            bars={[
              { label: 'Mon', value: 42 },
              { label: 'Tue', value: 58 },
            ]}
            width={320}
            height={120}
          />
        </div>
        <div id="chartDonut">
          <DonutChart
            segments={[
              { label: 'API', value: 68 },
              { label: 'Webhooks', value: 22 },
              { label: 'Batch', value: 10 },
            ]}
            centerValue="68%"
            centerLabel="API"
          />
        </div>
        <div id="chartGauge">
          <Gauge value={72} label="Monthly API quota" />
        </div>
        <div id="chartSpark">
          <Sparkline data={[1, 5, 3]} label="Latency trend" />
        </div>
      </section>

      <section id="fixture-card">
        <Card>
          <Card.Header>
            <Card.Title>Gateway healthy</Card.Title>
          </Card.Header>
          <Card.Body>edge-eu-01 reporting normally.</Card.Body>
          <Card.Footer>Updated 2m ago</Card.Footer>
        </Card>
      </section>

      <section id="fixture-badge-avatar">
        <Badge intent="success" pulse>
          Healthy
        </Badge>
        <Avatar name="Rafi Cahyadi" status="online" />
        <AvatarGroup
          people={[
            { name: 'Rafi Cahyadi', status: 'online' },
            { name: 'Amelia Mahesa' },
            { name: 'Bagus Prasetyo', status: 'away' },
            { name: 'Sinta Nugraha' },
            { name: 'Dewi Lestari' },
          ]}
          max={4}
        />
      </section>

      <section id="fixture-timeline-stat">
        <Timeline
          items={[
            { id: 'dep', title: 'Deploy finished', description: 'edge-eu-01', time: '09:41', intent: 'success' },
            { id: 'alert', title: 'Latency alert resolved', time: '10:07', intent: 'warning' },
          ]}
        />
        <StatCard label="p95 latency" value="142 ms" delta={-12} hint="vs yesterday" />
        <StatCard label="Uptime" value="99.98%" delta={2} hint="90 days" />
      </section>

      <section id="fixture-skeleton">
        <Skeleton width={200} height={16} />
      </section>

      <section id="fixture-copybutton">
        <h2>CopyButton</h2>
        <CopyButton text="gw-token-123" />
      </section>

      <section id="fixture-emptystate">
        <h2>EmptyState</h2>
        <EmptyState
          title="No gateways yet"
          description="Create your first gateway to start routing traffic."
          action={
            <button type="button" onClick={() => setEmptyClicked('created')}>
              Create gateway
            </button>
          }
        />
        <div id="emptyValue">{emptyClicked || 'none'}</div>
      </section>

      <section id="fixture-fieldgroup">
        <h2>FieldGroup</h2>
        <FieldGroup id="fg-name" intent="error">
          <FieldGroup.Label>Gateway name</FieldGroup.Label>
          <FieldGroup.Input placeholder="edge-eu-03" />
          <FieldGroup.Hint>Lowercase region-prefixed name</FieldGroup.Hint>
          <FieldGroup.Error>Gateway name is required</FieldGroup.Error>
        </FieldGroup>
      </section>

      <section id="fixture-form">
        <h2>Form composition</h2>
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            setFormSubmitted('saved');
          }}
        >
          <FormSection title="Connection" description="How this gateway will be reached.">
            <FormGrid>
              <input id="formGwName" type="text" defaultValue="edge-eu-03" aria-label="Gateway name" />
            </FormGrid>
          </FormSection>
          <FormErrorSummary
            errors={[{ fieldId: 'formGwName', label: 'Gateway name', message: 'Must start with edge-' }]}
          />
          <FormActions>
            <button type="button">Cancel</button>
            <button type="submit">Save gateway</button>
          </FormActions>
        </Form>
        <div id="formValue">{formSubmitted || 'none'}</div>
      </section>

      <section id="fixture-progress-spinner">
        <h2>ProgressBar + Spinner</h2>
        <ProgressBar value={72} label="Monthly API quota" />
        <Spinner label="Syncing fleet" />
      </section>

      <section id="fixture-textarea">
        <h2>Textarea</h2>
        <Textarea
          id="deployNotes"
          label="Deployment notes"
          value={textareaValue}
          onChange={(e) => setTextareaValue(e.target.value)}
          maxLength={160}
          hint="Audit log entry attached"
        />
        <div id="textareaCounter">{textareaValue.length} / 160</div>
      </section>

      <section id="fixture-toast-direct">
        <h2>ToastItem + ToastStack (direct)</h2>
        <ToastStack
          toasts={directToasts}
          onDismiss={(id) => {
            setDirectToasts((prev) => prev.filter((t) => t.id !== id));
            setToastDirectDismissed(id);
          }}
        />
        {directItemVisible && (
          <ToastItem
            toast={{ id: 'direct-2', intent: 'info', message: 'Single item', duration: 0 }}
            onDismiss={() => {
              setDirectItemVisible(false);
              setToastDirectDismissed('item-direct');
            }}
          />
        )}
        <div id="toastDirectValue">{toastDirectDismissed || 'none'}</div>
      </section>
    </main>
    </ToastProvider>
  );
}

function ToastProbe() {
  const { addToast } = useToast();
  return (
    <button
      type="button"
      id="pushToastBtn"
      onClick={() =>
        addToast({ intent: 'success', title: 'Deployment finished', message: 'edge-eu-01 is healthy' })
      }
    >
      Push success toast
    </button>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
