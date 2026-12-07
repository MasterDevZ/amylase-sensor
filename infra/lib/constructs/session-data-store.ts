import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table, TableEncryption } from 'aws-cdk-lib/aws-dynamodb';
import type { IGrantable } from 'aws-cdk-lib/aws-iam';
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  HttpMethods,
  ObjectOwnership,
} from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

const SESSIONS_PREFIX = 'sessions/*';

export interface SessionDatastoreProps {
  /** Every object in the bucket is deleted this many days after it was written. */
  readonly fileRetentionDays: number;
}

/** Users, sessions and device records in DynamoDB, plus a private S3 bucket with access logging. Retained on stack deletion. */
export class SessionDatastore extends Construct {
  readonly usersTable: Table;
  readonly sessionsTable: Table;
  /** Failed sign-ins, unsafe uploads and blocks per device; administrators edit it in the console. */
  readonly devicesTable: Table;
  readonly bucket: Bucket;
  readonly accessLogsBucket: Bucket;

  constructor(scope: Construct, id: string, props: SessionDatastoreProps) {
    super(scope, id);

    const tableDefaults = {
      billingMode: BillingMode.PAY_PER_REQUEST,
      encryption: TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      timeToLiveAttribute: 'ttl',
    };

    this.usersTable = new Table(this, 'UsersTable', {
      ...tableDefaults,
      partitionKey: { name: 'username', type: AttributeType.STRING },
    });

    this.sessionsTable = new Table(this, 'SessionsTable', {
      ...tableDefaults,
      partitionKey: { name: 'sessionId', type: AttributeType.STRING },
      sortKey: { name: 'itemType', type: AttributeType.STRING },
    });

    this.devicesTable = new Table(this, 'DevicesTable', {
      ...tableDefaults,
      partitionKey: { name: 'deviceKey', type: AttributeType.STRING },
    });

    this.accessLogsBucket = new Bucket(this, 'AccessLogsBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_PREFERRED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ id: 'expire-access-logs', expiration: Duration.days(90) }],
    });

    this.bucket = new Bucket(this, 'PhotosBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      serverAccessLogsBucket: this.accessLogsBucket,
      serverAccessLogsPrefix: 'photos-bucket-logs/',
      lifecycleRules: [
        { id: 'delete-files-after-retention', expiration: Duration.days(props.fileRetentionDays) },
      ],
    });
  }

  /** Lets pages served from 'origins' upload photos straight to the bucket with presigned links. */
  allowBrowserUploadsFrom(origins: readonly string[]): void {
    this.bucket.addCorsRule({
      allowedMethods: [HttpMethods.PUT],
      allowedOrigins: [...origins],
      allowedHeaders: ['content-type'],
      maxAge: 3000,
    });
  }

  /** Environment variables the app reads to find these resources. */
  get environment(): Record<string, string> {
    return {
      USERS_TABLE: this.usersTable.tableName,
      SESSIONS_TABLE: this.sessionsTable.tableName,
      DEVICES_TABLE: this.devicesTable.tableName,
      BUCKET_NAME: this.bucket.bucketName,
    };
  }

  /**
   * Least-privilege access for the app: no scans, objects only under sessions/ (deletes only to
   * clean staging keys / move unsafe uploads) and quarantine/ (write only).
   */
  grantAppAccess(grantee: IGrantable): void {
    this.usersTable.grant(grantee, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    this.devicesTable.grant(
      grantee,
      'dynamodb:GetItem',
      'dynamodb:BatchGetItem',
      'dynamodb:UpdateItem',
    );
    this.sessionsTable.grant(
      grantee,
      'dynamodb:GetItem',
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
      'dynamodb:Query',
    );
    this.bucket.grantRead(grantee, SESSIONS_PREFIX);
    this.bucket.grantPut(grantee, SESSIONS_PREFIX);
    this.bucket.grantDelete(grantee, SESSIONS_PREFIX);
    this.bucket.grantPut(grantee, 'quarantine/*');
  }
}
