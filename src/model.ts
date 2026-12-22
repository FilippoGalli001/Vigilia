// Vigilia domain model. Everything the solver knows about a dinner is data:
// people, items in someone's custody, exclusive resources, tasks, courses and
// ordered preferences. The solver never branches on a name or a phrase.
//
// Time is an integer number of minutes from the dinner's clock origin
// (for the example dinner, 19:00). Every interval is half-open: [start, end).

export type Minute = number;
export type Interval = [Minute, Minute];

export interface Person {
  id: string;
  name: string;
  /** Minute the person is physically available in the kitchen. */
  availableFrom: Minute;
}

export interface Item {
  id: string;
  label: string;
  /** Person currently holding the item, or null once it is in the kitchen. */
  holder: string | null;
  /** Minute the item became physically available in the kitchen, when known. */
  availableAt?: Minute;
}

export interface Resource {
  id: string;
  label: string;
  /** Minute from which the resource can take new work. Started tasks already hold it. */
  availableFrom: Minute;
  /**
   * Minutes the resource needs between two jobs with different settings, for
   * example an oven going from 200 °C to 180 °C. Zero or absent: none.
   */
  changeover?: number;
}

/** A span of the task during which its assignee is busy. */
export interface HandSpan {
  /** Measured from the task start, or from the task end. */
  anchor: 'start' | 'end';
  offset: number;
  length: number;
}

export type TaskStatus = 'planned' | 'started' | 'done';

export interface Task {
  id: string;
  label: string;
  duration: number;
  assignee: string | null;
  resources: string[];
  /** Setting the task needs on each resource it uses, e.g. { oven: "180C" }. */
  settings?: Record<string, string>;
  hands: HandSpan[];
  /** Items that must be in the kitchen before the task starts. */
  needs: string[];
  /** Course the task is served with. */
  course: string;
  /** Minimum and maximum minutes between task end and its course. */
  minHold: number;
  maxHold: number | null;
  status: TaskStatus;
  /** Fixed interval once the task is physically under way. */
  locked?: Interval;
  /** Start time already agreed with the assignee, kept when possible. */
  agreedStart?: Minute;
  /** Where the work happens, for display only (e.g. "Stove"). Never read by the solver. */
  station?: string;
}

export interface Course {
  id: string;
  label: string;
  time: Minute;
  /** Course that must not be served later than this one. */
  notBefore?: string;
}

export type Objective =
  | { kind: 'keepAgreedStart'; task: string }
  | { kind: 'freshness'; task: string }
  | { kind: 'slackTarget'; task: string; target: number };

export interface DinnerSpec {
  title: string;
  /** Clock label of minute 0, for display only, e.g. "19:00". */
  origin: string;
  people: Person[];
  items: Item[];
  resources: Resource[];
  tasks: Task[];
  courses: Course[];
  objectives: Objective[];
}

export interface Placement {
  task: string;
  interval: Interval;
}

export interface Plan {
  placements: Record<string, Interval>;
  courses: Record<string, Minute>;
  rank: number[];
}

export interface SolveQuery {
  spec: DinnerSpec;
  now: Minute;
  /** Course times to evaluate instead of the spec values. */
  courseTimes?: Record<string, Minute>;
}
