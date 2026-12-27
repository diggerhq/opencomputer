import { useState } from 'react'
import {
  Bold,
  ChevronDown,
  CircleAlert,
  Inbox,
  Info,
  Italic,
  Search,
} from 'lucide-react'
import { Loading, LoadingPage } from '@/components/loading'
import { EmptyState } from '@/components/empty-state'
import { Field, Input } from '@/components/form'
import {
  Panel,
  PanelContent,
  PanelHeader,
  PanelTitle,
} from '@/components/panel'
import { StatusBadge } from '@/components/status-badge'
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Toggle } from '@/components/ui/toggle'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Line, Section } from './kit'

export function Forms() {
  const [view, setView] = useState('list')
  return (
    <Section title="Form">
      <Line label="Field" note="Label, control, help or error.">
        <Field
          label="Name"
          htmlFor="gallery-field"
          description="Shown to everyone in the project."
          className="w-56"
        >
          <Input id="gallery-field" placeholder="Billing service" />
        </Field>
        <Field
          label="Branch"
          htmlFor="gallery-error"
          error="There is no such branch."
          className="w-56"
        >
          <Input id="gallery-error" aria-invalid defaultValue="mian" />
        </Field>
      </Line>
      <Line label="InputGroup">
        <InputGroup className="w-56">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput placeholder="Search" aria-label="Search" />
        </InputGroup>
      </Line>
      <Line label="Checkbox">
        <Checkbox id="gallery-on" defaultChecked />
        <Label htmlFor="gallery-on">On</Label>
        <Checkbox id="gallery-off" className="ml-3" />
        <Label htmlFor="gallery-off">Off</Label>
        <Checkbox id="gallery-no" className="ml-3" disabled />
        <Label htmlFor="gallery-no">Disabled</Label>
      </Line>
      <Line label="Switch">
        <Switch aria-label="On" defaultChecked />
        <Switch aria-label="Off" />
        <Switch aria-label="Disabled" disabled />
      </Line>
      <Line label="ToggleGroup" note="One of two or three views.">
        <ToggleGroup
          type="single"
          size="sm"
          value={view}
          onValueChange={(v) => v && setView(v)}
          aria-label="View"
        >
          <ToggleGroupItem value="list">List</ToggleGroupItem>
          <ToggleGroupItem value="board">Board</ToggleGroupItem>
        </ToggleGroup>
      </Line>
      <Line label="Toggle" note="On or off, by itself.">
        <Toggle size="sm" aria-label="Bold" defaultPressed>
          <Bold />
        </Toggle>
        <Toggle size="sm" variant="outline" aria-label="Italic">
          <Italic />
        </Toggle>
      </Line>
    </Section>
  )
}

export function Content() {
  return (
    <Section title="Content">
      <Alert>
        <Info />
        <AlertTitle>The trial ends on Friday</AlertTitle>
        <AlertDescription>Your work stays as it is.</AlertDescription>
        <AlertAction>
          <Button size="xs" variant="outline">
            See plans
          </Button>
        </AlertAction>
      </Alert>
      <Alert variant="destructive">
        <CircleAlert />
        <AlertTitle>The deploy failed</AlertTitle>
        <AlertDescription>The build could not find its entry.</AlertDescription>
      </Alert>
      <Panel>
        <PanelHeader>
          <PanelTitle>Services</PanelTitle>
        </PanelHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Sessions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(
              [
                ['Billing service', 'running', 128],
                ['Release notes', 'pending', 12],
                ['Importer', 'error', 3],
                ['Archive', 'stopped', 0],
                ['Search', 'hibernated', 41],
              ] as const
            ).map(([name, status, n]) => (
              <TableRow key={name}>
                <TableCell>{name}</TableCell>
                <TableCell>
                  <StatusBadge status={status} />
                </TableCell>
                <TableCell className="text-right tabular-nums">{n}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Panel>
      <Panel>
        <EmptyState
          icon={Inbox}
          title="No sessions yet"
          description="They show here once one has started."
          action={<Button size="sm">Start one</Button>}
        />
      </Panel>
      <Panel>
        <PanelContent className="space-y-4">
          <Loading>Loading secrets…</Loading>
          <Loading center className="min-h-16" />
          <LoadingPage />
        </PanelContent>
      </Panel>
      <Panel>
        <PanelContent className="space-y-2">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
        </PanelContent>
      </Panel>
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">Overview</TabsTrigger>
          <TabsTrigger value="b">Activity</TabsTrigger>
        </TabsList>
        <TabsContent value="a">What the first tab holds.</TabsContent>
        <TabsContent value="b">What the second one does.</TabsContent>
      </Tabs>
      <Separator />
      <Collapsible defaultOpen>
        <CollapsibleTrigger asChild>
          <Button size="sm" variant="ghost">
            <ChevronDown /> Details
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="text-muted-foreground px-3 pt-1">
          What was folded away.
        </CollapsibleContent>
      </Collapsible>
    </Section>
  )
}
