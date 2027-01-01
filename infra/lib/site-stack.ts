import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as pricingplanmanager from 'aws-cdk-lib/aws-pricingplanmanager';
import { gameDomain, GITHUB_REPO, RAZEWING_SUBJECT, type StageConfig } from './site-config.ts';
import { Feed } from './feed.ts';
import { importGitHubOidcProvider } from './oidc.ts';

export interface SiteStackProps extends cdk.StackProps {
  stage: StageConfig;
  certificate: acm.ICertificate;
  /** This stage's own web ACL (us-east-1); the CloudFront Free plan requires one per distribution. */
  webAclArn: string;
  /** When false, the distribution gets its certificate but no aliases and no DNS records. */
  attachDomains: boolean;
}

/**
 * One static-site stage: private S3 bucket behind a CloudFront distribution
 * (Origin Access Control), Route53 alias records, a directory-index CloudFront Function,
 * and a GitHub-environment-scoped OIDC role for content deploys.
 */
export class SiteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps) {
    super(scope, id, props);
    const { stage, certificate, webAclArn, attachDomains } = props;
    const isProd = stage.envName === 'prod';
    const wwwDomain = `www.${stage.zoneName}`;

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: stage.hostedZoneId,
      zoneName: stage.zoneName,
    });

    const domainNames = [stage.domainName, ...(stage.includeWww ? [wwwDomain] : []), gameDomain(stage)];

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: !isProd,
    });

    const rewriteFunction = new cloudfront.Function(this, 'RewriteFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(buildFunctionCode(stage.includeWww, stage.domainName, gameDomain(stage))),
    });

    // Contact form (Lambda + HTTP API + DynamoDB rate-limiter). Parked behind a per-env
    // flag: the code stays in the repo but nothing deploys until enableContactForm is set.
    // Functional prerequisites when enabling: the SecureString SSM parameter
    // `/website/<env>/contact-recipient`, the SES domain identity from the account baseline (sender),
    // and — while the account is in the SES sandbox — the recipient address itself verified
    // as an SES identity in this stack's region.
    let contactApi: apigwv2.HttpApi | undefined;
    let contactRecipientParameterName: string | undefined;
    if (stage.enableContactForm) {
      contactRecipientParameterName = `/website/${stage.envName}/contact-recipient`;
      const contactRateLimitTable = new dynamodb.Table(this, 'ContactRateLimitTable', {
        partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        timeToLiveAttribute: 'expiresAt',
        removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      const contactLogGroup = new logs.LogGroup(this, 'ContactFunctionLogGroup', {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      });
      const contactFunction = new lambda.Function(this, 'ContactFunction', {
        runtime: lambda.Runtime.NODEJS_26_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline(buildContactFunctionCode()),
        memorySize: 128,
        timeout: cdk.Duration.seconds(10),
        logGroup: contactLogGroup,
        environment: {
          ALLOWED_ORIGIN: `https://${stage.domainName}`,
          SENDER_ADDRESS: `contact@${stage.zoneName}`,
          RECIPIENT_PARAMETER_NAME: contactRecipientParameterName,
          RATE_LIMIT_TABLE_NAME: contactRateLimitTable.tableName,
          // One-minute fixed window. Per-IP and per-reply-to caps bound a single sender
          // (or one address reused across IPs); global is a backstop against distributed
          // bots that clear the WAF challenge. Scripted clients never reach here.
          RATE_LIMIT_WINDOW_SECONDS: '60',
          MAX_MESSAGES_GLOBAL: '20',
          MAX_MESSAGES_PER_IP: '5',
          MAX_MESSAGES_PER_REPLY_TO: '5',
        },
      });
      contactRateLimitTable.grantReadWriteData(contactFunction);
      contactFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${contactRecipientParameterName}`],
        }),
      );
      contactFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['ses:SendEmail'],
          resources: [`arn:aws:ses:${this.region}:${this.account}:identity/*`],
        }),
      );

      contactApi = new apigwv2.HttpApi(this, 'ContactApi', {
        apiName: `website-contact-${stage.envName}`,
        description: `Contact form endpoint for ${stage.domainName}`,
        createDefaultStage: false,
      });
      contactApi.addRoutes({
        path: '/api/contact',
        methods: [apigwv2.HttpMethod.POST],
        integration: new integrations.HttpLambdaIntegration('ContactIntegration', contactFunction),
      });
      new apigwv2.HttpStage(this, 'ContactApiDefaultStage', {
        httpApi: contactApi,
        stageName: '$default',
        autoDeploy: true,
        throttle: {
          burstLimit: 10,
          rateLimit: 1,
        },
      });
    }

    const additionalBehaviors: Record<string, cloudfront.BehaviorOptions> = {};
    if (contactApi) {
      additionalBehaviors['api/contact'] = {
        origin: new origins.HttpOrigin(`${contactApi.apiId}.execute-api.${this.region}.amazonaws.com`, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      };
    }

    const feed = stage.enableFeed ? new Feed(this, 'Feed', { site: stage }) : undefined;
    if (feed) {
      additionalBehaviors['api/feed*'] = {
        origin: new origins.HttpOrigin(`${feed.api.apiId}.execute-api.${this.region}.amazonaws.com`, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          customHeaders: { 'x-origin-verify': feed.originVerifyValue },
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      };
      additionalBehaviors['feed-media/*'] = {
        origin: origins.S3BucketOrigin.withOriginAccessControl(feed.mediaBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
      };
    }

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      domainNames: attachDomains ? domainNames : undefined,
      certificate,
      webAclId: webAclArn,
      defaultRootObject: 'index.html',
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        functionAssociations: [
          { function: rewriteFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors,
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 404, responsePagePath: '/404.html', ttl: cdk.Duration.minutes(5) },
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: '/404.html', ttl: cdk.Duration.minutes(5) },
      ],
    });

    // Flat-rate Free plan: $0 for CloudFront and the web ACL, no overage charges.
    new pricingplanmanager.CfnSubscription(this, 'PricingPlan', {
      planFamily: 'CloudFront',
      planTier: 'FREE',
      resourceArns: [distribution.distributionArn, webAclArn],
    });

    if (attachDomains) {
      const aliasTarget = route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(distribution));
      new route53.ARecord(this, 'AliasA', { zone, recordName: stage.domainName, target: aliasTarget });
      new route53.AaaaRecord(this, 'AliasAAAA', { zone, recordName: stage.domainName, target: aliasTarget });
      new route53.ARecord(this, 'GameAliasA', { zone, recordName: gameDomain(stage), target: aliasTarget });
      new route53.AaaaRecord(this, 'GameAliasAAAA', { zone, recordName: gameDomain(stage), target: aliasTarget });
      if (stage.includeWww) {
        new route53.ARecord(this, 'WwwAliasA', { zone, recordName: wwwDomain, target: aliasTarget });
        new route53.AaaaRecord(this, 'WwwAliasAAAA', { zone, recordName: wwwDomain, target: aliasTarget });
      }
    }

    const gitHubOidcProvider = importGitHubOidcProvider(this, stage.account);

    // Environment-scoped CI role: only this stage's GitHub environment can assume it, and it
    // can only touch this stage's bucket, distribution, and SSM parameters.
    const contentRole = new iam.Role(this, 'ContentDeployRole', {
      roleName: `website-content-${stage.envName}`,
      description: `GitHub Actions role to deploy ${stage.envName} site content`,
      assumedBy: new iam.OpenIdConnectPrincipal(gitHubOidcProvider, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `repo:${GITHUB_REPO}:environment:${stage.githubEnvironment}`,
        },
      }),
    });
    bucket.grantReadWrite(contentRole);
    contentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
      }),
    );
    contentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/website/${stage.envName}/*`],
      }),
    );

    // The game's own pipeline may add files under razewing/ and nothing else.
    const razewingRole = new iam.Role(this, 'RazewingDeployRole', {
      roleName: `website-razewing-${stage.envName}`,
      description: `GitHub Actions role to upload the built game to ${stage.envName}`,
      assumedBy: new iam.OpenIdConnectPrincipal(gitHubOidcProvider, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          'token.actions.githubusercontent.com:sub': `repo:${RAZEWING_SUBJECT}:environment:${stage.githubEnvironment}`,
        },
      }),
    });
    bucket.grantPut(razewingRole, 'razewing/*');
    razewingRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/${distribution.distributionId}`],
      }),
    );
    razewingRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: ['bucket-name', 'distribution-id'].map(
          (name) => `arn:aws:ssm:${this.region}:${this.account}:parameter/website/${stage.envName}/${name}`,
        ),
      }),
    );

    new ssm.StringParameter(this, 'BucketNameParam', {
      parameterName: `/website/${stage.envName}/bucket-name`,
      stringValue: bucket.bucketName,
    });
    new ssm.StringParameter(this, 'DistributionIdParam', {
      parameterName: `/website/${stage.envName}/distribution-id`,
      stringValue: distribution.distributionId,
    });

    new cdk.CfnOutput(this, 'SiteUrl', { value: `https://${stage.domainName}` });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new cdk.CfnOutput(this, 'DistributionDomain', { value: distribution.distributionDomainName });
    if (contactRecipientParameterName) {
      new cdk.CfnOutput(this, 'ContactRecipientParameterName', { value: contactRecipientParameterName });
    }
    if (feed) {
      new cdk.CfnOutput(this, 'FeedTokenParameterName', { value: feed.tokenParameterName });
    }
    new cdk.CfnOutput(this, 'ContentRoleArn', { value: contentRole.roleArn });
  }
}

/**
 * CloudFront viewer-request function (cloudfront-js-2.0, ES5.1-safe):
 *  - rewrites directory-style URLs to their index.html (OAC uses the S3 REST origin, which
 *    does no index resolution)
 *  - for prod, 301-redirects www.<apex> to the bare apex
 *  - opens the game's own address on the game's page, and sends its links to other pages back
 *    to the site
 */
export function buildFunctionCode(redirectWww: boolean, apex: string, game: string): string {
  const redirectBlock = redirectWww
    ? `  if (host.indexOf('www.') === 0) {
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: 'https://${apex}' + request.uri } }
    };
  }
`
    : '';
  return `function handler(event) {
  var request = event.request;
  var host = request.headers.host.value;
${redirectBlock}  var uri = request.uri;
  if (host === '${game}') {
    if (uri === '/') {
      request.uri = '/fun/games/razewing/index.html';
      return request;
    }
    if (uri.lastIndexOf('.') < uri.lastIndexOf('/') + 1) {
      return {
        statusCode: 302,
        statusDescription: 'Found',
        headers: { location: { value: 'https://${apex}' + uri } }
      };
    }
  }
  if (uri.charAt(uri.length - 1) === '/') {
    request.uri = uri + 'index.html';
  } else if (uri.lastIndexOf('.') < uri.lastIndexOf('/')) {
    request.uri = uri + '/index.html';
  }
  return request;
}`;
}

function buildContactFunctionCode(): string {
  return String.raw`
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const { DynamoDBClient, UpdateItemCommand } = require('@aws-sdk/client-dynamodb');
const { createHash } = require('node:crypto');

const ssm = new SSMClient({});
const ses = new SESClient({});
const dynamodb = new DynamoDBClient({});
let cachedRecipient;

exports.handler = async (event) => {
  const headers = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };

  try {
    const origin = getHeader(event.headers, 'origin');
    if (origin && process.env.ALLOWED_ORIGIN && origin !== process.env.ALLOWED_ORIGIN) {
      return json(403, { message: 'Forbidden' }, headers);
    }

    if (event.requestContext && event.requestContext.http && event.requestContext.http.method !== 'POST') {
      return json(405, { message: 'Method not allowed' }, headers);
    }

    const contentLength = Number(getHeader(event.headers, 'content-length') || 0);
    if (contentLength > 16384) {
      return json(413, { message: 'Message is too large' }, headers);
    }

    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || '', 'base64').toString('utf8')
      : event.body || '';
    const data = JSON.parse(rawBody || '{}');
    const name = clean(data.name, 120);
    const email = clean(data.email, 254);
    const message = clean(data.message, 4000);
    const honeypot = clean(data.company, 120);

    if (honeypot) {
      return json(200, { ok: true }, headers);
    }

    if (!name || !email || !message) {
      return json(400, { message: 'Name, email, and message are required' }, headers);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json(400, { message: 'Enter a valid email address' }, headers);
    }

    const sourceIp = getSourceIp(event);
    const rateLimit = await checkRateLimits(sourceIp, email);
    if (!rateLimit.allowed) {
      return json(429, { message: 'Too many messages. Please try again later.' }, headers);
    }

    const recipient = await getRecipient();
    await ses.send(new SendEmailCommand({
      Source: process.env.SENDER_ADDRESS,
      Destination: { ToAddresses: [recipient] },
      ReplyToAddresses: [email],
      Message: {
        Subject: {
          Data: 'Website contact: ' + name,
          Charset: 'UTF-8',
        },
        Body: {
          Text: {
            Data: [
              'Name: ' + name,
              'Email: ' + email,
              '',
              message,
            ].join('\n'),
            Charset: 'UTF-8',
          },
        },
      },
    }));

    return json(200, { ok: true }, headers);
  } catch (error) {
    console.error('Contact form failed', error && error.name ? error.name : error);
    return json(500, { message: 'Message could not be sent' }, headers);
  }
};

async function getRecipient() {
  if (cachedRecipient) {
    return cachedRecipient;
  }

  const response = await ssm.send(new GetParameterCommand({
    Name: process.env.RECIPIENT_PARAMETER_NAME,
    WithDecryption: true,
  }));
  cachedRecipient = response.Parameter && response.Parameter.Value;
  if (!cachedRecipient) {
    throw new Error('Missing contact recipient');
  }
  return cachedRecipient;
}

async function checkRateLimits(sourceIp, email) {
  const windowSeconds = Number(process.env.RATE_LIMIT_WINDOW_SECONDS || 3600);
  const now = Math.floor(Date.now() / 1000);
  const windowId = Math.floor(now / windowSeconds);
  const expiresAt = (windowId + 2) * windowSeconds;

  const checks = [
    {
      key: 'global#' + windowId,
      max: Number(process.env.MAX_MESSAGES_GLOBAL || 20),
    },
    {
      key: 'ip#' + hash(sourceIp || 'unknown') + '#' + windowId,
      max: Number(process.env.MAX_MESSAGES_PER_IP || 5),
    },
    {
      key: 'reply#' + hash(email.toLowerCase()) + '#' + windowId,
      max: Number(process.env.MAX_MESSAGES_PER_REPLY_TO || 3),
    },
  ];

  try {
    for (const check of checks) {
      await dynamodb.send(new UpdateItemCommand({
        TableName: process.env.RATE_LIMIT_TABLE_NAME,
        Key: { pk: { S: check.key } },
        UpdateExpression: 'SET #count = if_not_exists(#count, :zero) + :one, expiresAt = :expiresAt',
        ConditionExpression: 'attribute_not_exists(#count) OR #count < :max',
        ExpressionAttributeNames: {
          '#count': 'count',
        },
        ExpressionAttributeValues: {
          ':zero': { N: '0' },
          ':one': { N: '1' },
          ':max': { N: String(check.max) },
          ':expiresAt': { N: String(expiresAt) },
        },
      }));
    }
  } catch (error) {
    if (error && error.name === 'ConditionalCheckFailedException') {
      return { allowed: false };
    }
    throw error;
  }

  return { allowed: true };
}

function clean(value, maxLength) {
  return String(value || '').trim().replace(/\r/g, '').slice(0, maxLength);
}

function getHeader(headers, name) {
  if (!headers) {
    return undefined;
  }
  const lowerName = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lowerName) {
      return headers[key];
    }
  }
  return undefined;
}

function getSourceIp(event) {
  const forwardedFor = getHeader(event.headers, 'x-forwarded-for');
  if (forwardedFor) {
    return forwardedFor.split(',')[0].trim();
  }
  return event.requestContext && event.requestContext.http
    ? event.requestContext.http.sourceIp
    : 'unknown';
}

function hash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 32);
}

function json(statusCode, body, headers) {
  return {
    statusCode,
    headers,
    body: JSON.stringify(body),
  };
}
`.trim();
}
