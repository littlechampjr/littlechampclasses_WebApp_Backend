#!/usr/bin/env bash
# Creates the AWS server for the API and live classes (run once, from the backend folder):
#   deploy/aws/provision.sh                      # uses sslip.io names, works without DNS
#   API_HOST=api.example.com LIVE_HOST=live.example.com deploy/aws/provision.sh
# Needs `aws configure` done (region ap-south-1). Writes deploy/aws/server.env (git-ignored).
set -euo pipefail
cd "$(dirname "$0")"
REGION=${AWS_REGION:-ap-south-1}
NAME=lcj-api
TYPE=${INSTANCE_TYPE:-c7i-flex.large}
KEY_NAME=lcj-ec2
KEY=$HOME/.ssh/$KEY_NAME.pem
BUCKET=${S3_BUCKET:-lcj-uploads-$(aws sts get-caller-identity --query Account --output text)}
aws() { command aws --region "$REGION" "$@"; }

echo "→ SSH key"
if [ ! -f "$KEY" ]; then
  aws ec2 create-key-pair --key-name $KEY_NAME --key-type ed25519 --query KeyMaterial --output text > "$KEY"
  chmod 600 "$KEY"
fi

echo "→ Firewall"
VPC=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
SG=$(aws ec2 describe-security-groups --filters Name=group-name,Values=$NAME Name=vpc-id,Values=$VPC --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
if [ "$SG" = "None" ] || [ -z "$SG" ]; then
  SG=$(aws ec2 create-security-group --group-name $NAME --description "Little Champ API and live classes" --vpc-id $VPC --query GroupId --output text)
  MYIP=$(curl -fsS https://checkip.amazonaws.com)/32
  aws ec2 authorize-security-group-ingress --group-id $SG --ip-permissions \
    "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=$MYIP,Description=admin-ssh}]" \
    "IpProtocol=tcp,FromPort=80,ToPort=80,IpRanges=[{CidrIp=0.0.0.0/0}]" \
    "IpProtocol=tcp,FromPort=443,ToPort=443,IpRanges=[{CidrIp=0.0.0.0/0}]" \
    "IpProtocol=tcp,FromPort=7881,ToPort=7881,IpRanges=[{CidrIp=0.0.0.0/0,Description=livekit-tcp}]" \
    "IpProtocol=udp,FromPort=7882,ToPort=7882,IpRanges=[{CidrIp=0.0.0.0/0,Description=livekit-udp}]" >/dev/null
fi

echo "→ Upload bucket $BUCKET"
if ! aws s3api head-bucket --bucket "$BUCKET" 2>/dev/null; then
  aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration LocationConstraint=$REGION >/dev/null
  # Files are public to read (videos, PDFs for children); only the API can create them, through presigned links.
  aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=false,RestrictPublicBuckets=false
  aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":\"*\",\"Action\":\"s3:GetObject\",\"Resource\":\"arn:aws:s3:::$BUCKET/*\"}]}"
  aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration '{"CORSRules":[{"AllowedOrigins":["*"],"AllowedMethods":["PUT","GET","HEAD"],"AllowedHeaders":["*"],"MaxAgeSeconds":3600}]}'
fi

echo "→ Server role (S3 uploads without keys on the server)"
if ! command aws iam get-role --role-name $NAME >/dev/null 2>&1; then
  command aws iam create-role --role-name $NAME --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  command aws iam put-role-policy --role-name $NAME --policy-name uploads --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:PutObject\",\"s3:GetObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/*\"}]}"
  command aws iam create-instance-profile --instance-profile-name $NAME >/dev/null
  command aws iam add-role-to-instance-profile --instance-profile-name $NAME --role-name $NAME
  sleep 10 # the new profile takes a moment to be usable
fi

echo "→ Server"
ID=$(aws ec2 describe-instances --filters Name=tag:Name,Values=$NAME Name=instance-state-name,Values=pending,running,stopped --query 'Reservations[0].Instances[0].InstanceId' --output text)
if [ "$ID" = "None" ]; then
  AMI=$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)
  ID=$(aws ec2 run-instances --image-id $AMI --instance-type $TYPE --key-name $KEY_NAME --security-group-ids $SG \
    --iam-instance-profile Name=$NAME --user-data file://bootstrap.sh \
    --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=30,VolumeType=gp3,Encrypted=true}' \
    --metadata-options HttpTokens=required \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=$NAME}]" --query 'Instances[0].InstanceId' --output text)
fi
aws ec2 wait instance-running --instance-ids $ID

echo "→ Fixed public IP"
IP=$(aws ec2 describe-addresses --filters Name=tag:Name,Values=$NAME --query 'Addresses[0].PublicIp' --output text)
if [ "$IP" = "None" ]; then
  ALLOC=$(aws ec2 allocate-address --domain vpc --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=$NAME}]" --query AllocationId --output text)
  aws ec2 associate-address --instance-id $ID --allocation-id $ALLOC >/dev/null
  IP=$(aws ec2 describe-addresses --allocation-ids $ALLOC --query 'Addresses[0].PublicIp' --output text)
fi

DASHED=${IP//./-}
# The sslip.io names work at once (no DNS needed) and stay as aliases next to our own domain.
API_ALIAS=api-$DASHED.sslip.io
LIVE_ALIAS=live-$DASHED.sslip.io
API_HOST=${API_HOST:-$API_ALIAS}
LIVE_HOST=${LIVE_HOST:-$LIVE_ALIAS}
LK_KEY=$(grep -s '^LIVEKIT_KEY=' server.env | cut -d= -f2 || true)
LK_SECRET=$(grep -s '^LIVEKIT_SECRET=' server.env | cut -d= -f2 || true)
cat > server.env <<ENV
HOST=$IP
KEY=$KEY
API_HOST=$API_HOST
LIVE_HOST=$LIVE_HOST
API_ALIAS=$API_ALIAS
LIVE_ALIAS=$LIVE_ALIAS
LIVEKIT_KEY=${LK_KEY:-lcj$(openssl rand -hex 6)}
LIVEKIT_SECRET=${LK_SECRET:-$(openssl rand -hex 32)}
S3_BUCKET=$BUCKET
S3_PUBLIC_BASE_URL=https://$BUCKET.s3.$REGION.amazonaws.com
REGION=$REGION
ENV
chmod 600 server.env

echo "→ Waiting for the server to finish installing (a few minutes)"
for i in $(seq 1 60); do
  ssh -i "$KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 ubuntu@$IP 'test -f /var/lib/cloud/instance/boot-finished && command -v livekit-server >/dev/null' 2>/dev/null && break
  sleep 10
done
echo
echo "✓ Server $ID at $IP"
echo "  API:  https://$API_HOST   LiveKit: wss://$LIVE_HOST"
echo "  Allow $IP/32 in MongoDB Atlas → Network Access, then run deploy/aws/deploy.sh"
