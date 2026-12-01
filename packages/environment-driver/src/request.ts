// The private, one-operation pipe from Core. These types are never exposed to the model.
export type Scalar = string | number | boolean | null;
export interface DriverTarget {
  readonly engine: 'mysql' | 'oracle' | 'redis' | 'elasticsearch' | 'http' | 'nacos';
  readonly host: string;
  readonly ip: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly transport: 'verified' | 'developmentPlaintext';
  readonly ca?: string;
}
export interface DriverOperation {
  readonly kind: string;
  readonly field?: string;
  readonly term?: string;
  readonly object?: string;
  readonly document?: string;
  readonly content?: string;
  readonly table?: string;
  readonly fields?: string[];
  readonly values?: Scalar[];
  readonly matchColumn?: string;
  readonly matchValue?: Scalar;
  readonly limit?: number;
  readonly offset?: number;
}
